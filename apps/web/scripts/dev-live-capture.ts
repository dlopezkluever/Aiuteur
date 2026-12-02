// The dev-live capture and sampling run (#226; Record 7 §2; VERIFICATION §3.5, §7.1, §7.2). Usage, from the repository root:
//
//   AIUTEUR_ENV=dev-live DEV_LIVE_POSTGRES_URL=postgres://postgres@127.0.0.1:5432/postgres \
//     node apps/web/scripts/dev-live-capture.ts --ticket 103 --record T0-06 [--k 3] [--daily-cap-micros 200000]
//
// It creates a fresh local database (synthetic data only), runs the `treatment.draft` eval set k times per case on the capped
// eval Account, and writes the recorded proposals (packages/testing/recordings/treatment-draft.<record>.dev-live.json) and a
// content-free evidence record (change-records/<record>/EV-<ticket>-dev-live-<time>.json) for the ticket whose candidate ran.
// The key is read from `.env.dev-live`.
// The daily cap is this run's stated budget (VERIFICATION §7.2 Cost bounds); the provider-side hard limit bounds every run.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { Pool } from "pg";
import { migrateDatabase } from "@aiuteur/store";
import { composeDevLive, EVAL_SET as TREATMENT_DRAFT_EVAL_SET, isLocalEndpoint, runCapture } from "../src/composition/dev-live.ts";

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const arg = (name: string, fallback: number) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : Number(process.argv[at + 1]);
};
const named = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (!value || !/^[A-Za-z0-9-]+$/.test(value)) throw new Error(`--${name} required: the ticket and change record this evidence belongs to`);
  return value;
};
const ticket = named("ticket");
const record = named("record");
const recordings = `packages/testing/recordings/treatment-draft.${record}.dev-live.json`;
const k = arg("k", 3);
const dailyMicros = arg("daily-cap-micros", 200_000);
const base = process.env["DEV_LIVE_POSTGRES_URL"];
if (!base) throw new Error("DEV_LIVE_POSTGRES_URL required: a local PostgreSQL bootstrap connection");
// Checked again by the composition root for every role; checked here before creating anything.
if (!isLocalEndpoint(base)) throw new Error("DEV_LIVE_POSTGRES_URL is not on this machine (Record 7 DL7.1)");

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain", "--untracked-files=no") !== "";

const name = `dev_live_${randomUUID().replaceAll("-", "")}`;
const admin = new Pool({ connectionString: base });
await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
const url = (role?: string) => {
  const value = new URL(base);
  value.pathname = name;
  if (role) { value.username = role; value.password = ""; }
  return value.href;
};
try {
  await migrateDatabase(url());
  const root = await composeDevLive({ env: process.env, databaseUrl: url, keyFile: ".env.dev-live", fetch: (input, init) => fetch(input, { ...init, body: new Uint8Array(init.body) }) });
  try {
    const caps = { creator: { dailyMicros, monthlyMicros: null, perActionMicros: null }, ceiling: { dailyMicros: null, monthlyMicros: null } };
    const started = new Date();
    const run = await runCapture(root, { cases: TREATMENT_DRAFT_EVAL_SET.cases, k, caps });
    const stamp = started.toISOString().replace(/[-:]/g, "").slice(0, 13);
    const id = `EV-${ticket}-dev-live-${stamp}`;
    const live = run.proposals.map((p) => {
      if (p.source.kind === "synthetic") throw new Error("unreachable: the runner writes live sources only");
      return { operation: p.operation, step: p.step, response: p.response, source: { ...p.source } };
    });
    // Content-free (VERIFICATION §3.4): Offering, snapshot id, build digest, environment, date, outcomes, cost.
    const evidence = {
      id, check: "VC14 live sampling and §3.5 recorded-proposal capture", operation: "treatment.draft", environment: root.environment,
      offeringId: root.liveOffering.offeringId, profileSnapshotId: root.liveOffering.snapshotId,
      build: { commit, dirty, note: "dev-live runs from a checkout, not an image; the commit names the code that ran" },
      date: started.toISOString(), evalSet: { id: TREATMENT_DRAFT_EVAL_SET.id, version: TREATMENT_DRAFT_EVAL_SET.version, cases: TREATMENT_DRAFT_EVAL_SET.cases.map((c) => ({ id: c.id, risk: c.risk })) },
      k, budget: { evalAccountDailyCapMicros: dailyMicros, providerSideHardLimit: "set by the owner in the provider dashboard before first use (DL7.3)" },
      stopped: run.stopped, outcomes: run.report,
      // Binds the recordings file to this run: `loadRecordings` refuses any proposal whose response or input is not listed here.
      captured: live.map((p) => ({ step: p.step, generationId: p.source.generationId, responseDigest: p.source.responseDigest, inputDigest: sha256(p.source.input) })),
      // The compiled versions (treatment scaffold, dialect, compiler) as each Generation recorded them; the repair wording is REPAIR_SCAFFOLD at `build.commit`.
      versions: [...new Set(run.samples.flatMap((s) => (s.generation ? [JSON.stringify(s.generation.versions)] : [])))].map((v) => JSON.parse(v)),
      // Per Generation, content-free: how it settled, each call's role and guard verdict, and its actual cost.
      cost: { currency: "USD", actualMicros: run.spentMicros, generations: run.samples.filter((s) => s.generation !== null).map((s) => ({
        generationId: s.generation!.generationId, caseId: s.caseId, outcome: s.generation!.outcome?.outcome ?? null, reason: s.generation!.outcome?.reason ?? null,
        calls: s.generation!.calls.map((c) => ({ index: c.index, role: c.role, verdict: c.verdict })), actual: s.generation!.outcome?.actual ?? null,
      })) },
      recordings,
    };
    mkdirSync("packages/testing/recordings", { recursive: true });
    mkdirSync(`change-records/${record}`, { recursive: true });
    writeFileSync(recordings, `${JSON.stringify({ evidence: id, proposals: live }, null, 2)}\n`);
    writeFileSync(`change-records/${record}/${id}.json`, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify({ id, stopped: run.stopped, samples: run.samples.length, proposals: live.length, spentMicros: run.spentMicros, overall: run.report.overall }, null, 2));
  } finally { await root.close(); }
} finally {
  // Without FORCE: a closing pool's last connection may still be ending; terminating it would raise in that pool. Wait instead.
  for (let attempt = 0; ; attempt++) {
    try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); break; }
    catch (error) { if (attempt >= 50) throw error; await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  await admin.end();
}
