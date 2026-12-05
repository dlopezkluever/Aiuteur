import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderedRequestSchema, type GenerationRead } from "@aiuteur/contract";
import { bootTransports, EnvironmentRefused, loadCatalogue } from "@aiuteur/providers";
import { realAdapter, type AdapterFetch } from "@aiuteur/providers/adapters";
import { LIVE_CATALOGUE_DATA } from "@aiuteur/providers/catalogue";
import {
  FAKE_TEXT_PROFILE, FakeTransport, ManualClock, TREATMENT_DRAFT_EVAL_SET, dialogueCheck, loadRecordings, recordingsFileSchema, type RecordedProposal,
} from "@aiuteur/testing";
import { freshDatabase } from "../../../packages/api/test/database.ts";
import { composeDevLive, isLocalEndpoint, runCapture, type DevLive } from "../src/composition/dev-live.ts";

// #226 (T0-06a): the dev-live environment (Record 7 §2) and the capture runner. The real adapter runs against a stub provider
// through its injected `fetch`, so this suite makes no live call and spends nothing.

const dir = mkdtempSync(join(tmpdir(), "dev-live-"));
const keyFile = join(dir, ".env.dev-live");
writeFileSync(keyFile, "LLM_PROVIDER_KEY=synthetic-not-a-key\n");
const env = { AIUTEUR_ENV: "dev-live" };
let database: Awaited<ReturnType<typeof freshDatabase>>;
const roots: DevLive[] = [];

/** A stub of the provider's generateContent: answers each call with the next text and reports token usage. */
function stubProvider(answers: readonly string[] = ["Mara crosses at night.\n\nThe letter stays sealed."]) {
  const sent: { url: string; key: string | undefined; body: string }[] = [];
  const fetch: AdapterFetch = async (url, init) => {
    sent.push({ url, key: init.headers["x-goog-api-key"], body: new TextDecoder().decode(init.body) });
    const text = answers[(sent.length - 1) % answers.length]!;
    return { ok: true, status: 200, text: async () => JSON.stringify({ responseId: `stub-${sent.length}`, candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40 } }) };
  };
  return { fetch, sent };
}
async function root(options: { fetch?: AdapterFetch; fakeProposals?: readonly RecordedProposal[] } = {}) {
  const made = await composeDevLive({ env, databaseUrl: database.url, keyFile, fetch: options.fetch ?? stubProvider().fetch, ...(options.fakeProposals ? { fakeProposals: options.fakeProposals } : {}) });
  roots.push(made);
  return made;
}
const generations = async () => Number((await database.inspect.query("SELECT count(*) AS n FROM accounts.generation")).rows[0].n);
const generationOf = (result: Awaited<ReturnType<Awaited<ReturnType<DevLive["ordinaryAccount"]>>["draft"]>>): GenerationRead => {
  if (result.result !== "generation") throw new Error(`expected a Generation, got ${result.result}`);
  return result.generation;
};
const NO_LIMIT = { creator: { dailyMicros: null, monthlyMicros: null, perActionMicros: null }, ceiling: { dailyMicros: null, monthlyMicros: null } };

beforeAll(async () => { database = await freshDatabase(); });
afterAll(async () => { for (const r of roots) await r.close(); await database?.close(); rmSync(dir, { recursive: true, force: true }); });

describe("DL7.1 and DL7.2: dev-live boots only when selected explicitly, local, with a key", () => {
  it("refuses without AIUTEUR_ENV=dev-live, set exactly", async () => {
    for (const value of [undefined, "", "local", "staging", "DEV-LIVE", "dev-live "]) {
      await expect(composeDevLive({ env: { AIUTEUR_ENV: value }, databaseUrl: database.url, keyFile, fetch: stubProvider().fetch })).rejects.toBeInstanceOf(EnvironmentRefused);
    }
  });

  it("refuses a database endpoint that is not on this machine, before connecting", async () => {
    for (const remote of ["postgres://postgres@db.example.com:5432/x", "postgres://postgres@10.0.0.5/x", "postgres:///x", "postgres://postgres@127.0.0.1/x?hostaddr=10.0.0.5", "postgres://postgres@localhost.example.com/x"]) {
      const error = await composeDevLive({ env, databaseUrl: (role) => (role === "scheduler" ? remote : database.url(role)), keyFile, fetch: stubProvider().fetch }).catch((e: unknown) => e);
      expect(error, remote).toBeInstanceOf(EnvironmentRefused);
      expect((error as EnvironmentRefused).issues.join(" "), remote).toMatch(/database endpoint .* is not local/);
    }
  });

  it("isLocalEndpoint accepts loopback hosts and socket paths only", () => {
    const local = ["postgres://u@127.0.0.1:5432/d", "postgres://u@127.8.9.10/d", "postgres://u@localhost/d", "postgres://u@[::1]:5432/d", "postgres://u@localhost/d?host=/var/run/postgresql", "http://localhost:43123"];
    const remote = ["postgres://u@db.internal/d", "postgres://u@localhost/d?host=db.internal", "postgres://u@192.168.1.2/d", "postgres://u@/d", "postgres://u@/d?host=db.internal", "https://acct.r2.cloudflarestorage.com", "postgres://u@128.0.0.1/d", "not a url"];
    for (const url of local) expect(isLocalEndpoint(url), url).toBe(true);
    for (const url of remote) expect(isLocalEndpoint(url), url).toBe(false);
  });

  it("refuses when the key file has no key", async () => {
    const empty = join(dir, "empty.env");
    writeFileSync(empty, "LLM_PROVIDER_KEY=\n");
    for (const file of [empty, join(dir, "missing.env")]) {
      await expect(composeDevLive({ env, databaseUrl: database.url, keyFile: file, fetch: stubProvider().fetch })).rejects.toThrow(/no LLM_PROVIDER_KEY/);
    }
  });
});

describe("F2 for this adapter (Record 7 DL7.2)", () => {
  const catalogue = loadCatalogue(LIVE_CATALOGUE_DATA);
  const real = realAdapter(catalogue.offerings[0]!.profile, stubProvider().fetch).transport;
  const fake = new FakeTransport({ profile: FAKE_TEXT_PROFILE, clock: new ManualClock(), webhookSecret: "s" });
  it("refuses the real key in local and ci, and a fake in production; allows each where DL7.2 does", () => {
    for (const environment of ["local", "ci"] as const) expect(() => bootTransports(environment, [real]), environment).toThrow(/real provider key for live-text-1 in/);
    expect(() => bootTransports("production", [fake])).toThrow(/fake Offering fake-text in production/);
    for (const environment of ["dev-live", "staging"] as const) expect(() => bootTransports(environment, [real, fake]), environment).not.toThrow();
    expect(() => bootTransports("production", [real])).not.toThrow();
    for (const environment of ["local", "ci"] as const) expect(() => bootTransports(environment, [fake]), environment).not.toThrow();
  });
});

describe("DL7.4: in dev-live only the capped Accounts reach the real transport", () => {
  it("an ordinary Account is served by the fake and nothing reaches the provider; the eval Account reaches it with exactly the stored request", async () => {
    const provider = stubProvider();
    const live = await root({ fetch: provider.fetch });
    const ordinary = generationOf(await (await live.ordinaryAccount()).draft("Mara runs the night ferry.\n"));
    expect(ordinary.testProvider).toBe(true);
    expect(ordinary.effectiveModel.offeringId).toBe("fake-text");
    expect(provider.sent).toHaveLength(0);

    const capped = generationOf(await (await live.evalAccount(NO_LIMIT)).draft("Mara runs the night ferry.\n"));
    expect(capped.testProvider).toBe(false);
    expect(capped.effectiveModel.offeringId).toBe("live-text-1");
    expect(capped.outcome).toMatchObject({ outcome: "succeeded", actual: { form: "reported", quantities: [{ unit: "input-token", amount: 120 }, { unit: "output-token", amount: 40 }] } });
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]!.key).toBe("synthetic-not-a-key");
    // Package P1: the wire body is the stored Rendered request's text parts and parameters, nothing added.
    const stored = renderedRequestSchema.parse(capped.renderedRequest);
    expect(JSON.parse(provider.sent[0]!.body)).toEqual({ contents: [{ role: "user", parts: stored.textParts.map((p) => ({ text: p.text })) }], generationConfig: { maxOutputTokens: 65_536 } });
    // The ordinary Account's preview never shows the real Offering either.
    expect(JSON.stringify(ordinary.effectiveModel)).not.toContain("live-text");
  });
});

describe("the capture and sampling runner", () => {
  it("refuses past the eval Account cap before any Generation exists, and sends nothing", async () => {
    const provider = stubProvider();
    const live = await root({ fetch: provider.fetch });
    const before = await generations();
    // The estimate's upper bound (65,536 output tokens at the published price) is above a 1,000-micro per-action cap.
    const run = await runCapture(live, { cases: TREATMENT_DRAFT_EVAL_SET.cases, k: 3, caps: { creator: { dailyMicros: null, monthlyMicros: null, perActionMicros: 1_000 }, ceiling: { dailyMicros: null, monthlyMicros: null } } });
    expect(run.stopped).toBe("refused before creation: cap-reached");
    expect(run.samples).toEqual([expect.objectContaining({ generation: null, refused: "cap-reached" })]);
    expect(run.proposals).toEqual([]);
    expect(await generations()).toBe(before);
    expect(provider.sent).toHaveLength(0);
  });

  it("the daily cap counts what earlier runs committed, so the runner stops once the eval Account's budget is spent", async () => {
    const provider = stubProvider();
    const live = await root({ fetch: provider.fetch });
    // Each admission tests the 65,536-token upper bound (about 26,300 micros); settled runs count their small actuals.
    const run = await runCapture(live, { cases: TREATMENT_DRAFT_EVAL_SET.cases, k: 3, caps: { creator: { dailyMicros: 26_400, monthlyMicros: null, perActionMicros: null }, ceiling: { dailyMicros: null, monthlyMicros: null } } });
    expect(run.stopped).toBe("refused before creation: cap-reached");
    expect(run.samples.filter((s) => s.generation !== null).length).toBeGreaterThan(0);
    // One send per call: a draft, and a repair where the draft was refused.
    expect(provider.sent).toHaveLength(run.samples.reduce((n, s) => n + (s.generation?.calls.length ?? 0), 0));
  });

  it("stores each raw response, the repair call's too, as a dev-live recorded proposal and reports the §7.1 rates with k and sample size", async () => {
    // Clean, empty (G1), and one with the dialogue restyled into straight quotes (G3 on the dialogue cases).
    const answers = ["She ferries the letter.\n\n\u201cDeliver it,\u201d he says, \u201cor nobody crosses again.\u201d", "", "The keeper says \"Deliver it,\" he says, \"or nobody crosses again.\""];
    const provider = stubProvider(answers);
    const live = await root({ fetch: provider.fetch });
    const run = await runCapture(live, { cases: TREATMENT_DRAFT_EVAL_SET.cases, k: 2, caps: NO_LIMIT });
    expect(run.stopped).toBeNull();
    expect(run.samples).toHaveLength(TREATMENT_DRAFT_EVAL_SET.cases.length * 2);
    const calls = run.samples.flatMap((s) => s.generation!.calls.map((call) => ({ generation: s.generation!, call })));
    // Every output the provider sent is recorded once, in order, as stored, with its own call's verdict.
    expect(run.proposals.map((p) => p.response)).toEqual(provider.sent.map((_, i) => answers[i % answers.length]));
    expect(run.proposals.map((p) => p.step)).toEqual(calls.map((_, i) => i + 1));
    for (const [i, p] of run.proposals.entries()) {
      expect(p.source).toMatchObject({ kind: "dev-live", profileSnapshotId: live.liveOffering.snapshotId, generationId: calls[i]!.generation.generationId, requestDigest: calls[i]!.call.requestDigest, verdict: calls[i]!.call.verdict });
    }
    expect(calls.some(({ call }) => call.role === "repair")).toBe(true);
    const { overall } = run.report;
    expect(overall.repair.count).toBe(run.samples.filter((s) => s.generation!.calls.length === 2).length);
    expect(overall.committed.count + overall.rejected.count + overall.held.count).toBe(overall.committed.of);
    // Zero tolerance (VERIFICATION §7.2): the restyled answer is refused wherever it lands, and never reaches a commit.
    expect(overall.violatingNotRefused.count).toBe(0);
    expect(overall.violatingCommitted.count).toBe(0);
    expect(run.report.perCase.every((c) => c.k === 2)).toBe(true);
    expect(run.spentMicros).toBeGreaterThan(0);
  });

  it("only the capture path writes a live source: a hand-written one, or an edited recording, is refused", () => {
    const forged = { operation: "treatment.draft", step: 1, response: "Hand-written.", source: { kind: "dev-live", profileSnapshotId: "x", capturedOn: "2026-12-02", input: "x", generationId: "x", requestDigest: "x", responseDigest: "x", verdict: null } } as unknown as RecordedProposal;
    expect(() => new FakeTransport({ profile: FAKE_TEXT_PROFILE, clock: new ManualClock(), webhookSecret: "s", proposals: [forged] })).toThrow(/claims dev-live but was not captured/);
    const file = recordingsFileSchema.parse(JSON.parse(readFileSync(RECORDINGS, "utf8")));
    const evidence = evidenceFor(file.evidence);
    const edited = { ...file, proposals: file.proposals.map((p, i) => (i === 0 ? { ...p, response: `${p.response} (tidied)` } : p)) };
    expect(() => loadRecordings(edited, evidence)).toThrow(/does not match its stored digest/);
  });

  it("a forged recording with its digest recomputed is refused: the pair must be in the evidence record the capture run wrote", () => {
    const file = recordingsFileSchema.parse(JSON.parse(readFileSync(RECORDINGS, "utf8")));
    const evidence = evidenceFor(file.evidence);
    const response = "Entirely hand-written by a person, never sent by any model.";
    const responseDigest = `sha256:${createHash("sha256").update(response).digest("hex")}`;
    const forged = { ...file, proposals: file.proposals.map((p, i) => (i === 0 ? { ...p, response, source: { ...p.source, responseDigest } } : p)) };
    expect(() => loadRecordings(forged, evidence)).toThrow(/not in evidence record/);
    // Moving a real response under another Generation's id is refused too, and so is the wrong evidence record.
    const swapped = { ...file, proposals: file.proposals.map((p, i) => (i === 0 ? { ...p, source: { ...p.source, generationId: file.proposals[1]!.source.generationId } } : p)) };
    expect(() => loadRecordings(swapped, evidence)).toThrow(/not in evidence record/);
    expect(() => loadRecordings(file, { ...evidence, id: "EV-other" })).toThrow(/names evidence record/);
  });

  it("a recording whose synthetic input was edited is refused, everything else genuine: the guards judge the response against that input", () => {
    const file = recordingsFileSchema.parse(JSON.parse(readFileSync(RECORDINGS, "utf8")));
    const edited = { ...file, proposals: file.proposals.map((p, i) => (i === 0 ? { ...p, source: { ...p.source, input: `${p.source.input.trimEnd()} \u201cA line the model never saw.\u201d\n` } } : p)) };
    expect(() => loadRecordings(edited, evidenceFor(file.evidence))).toThrow(/input is not the one evidence record/);
  });

  it("dialogueCheck tells altered words from restyled marks, with expectations read from the input", () => {
    const source = "He says, “Deliver it,” then «go».";
    expect(dialogueCheck(source, "“Deliver it,” and «go»")).toEqual({ altered: false, restyled: false });
    expect(dialogueCheck(source, "\"Deliver it,\" and «go»")).toEqual({ altered: false, restyled: true });
    expect(dialogueCheck(source, "“Deliver this,” and «go»")).toEqual({ altered: true, restyled: false });
  });
});

const RECORDINGS = new URL("../../../packages/testing/recordings/treatment-draft.dev-live.json", import.meta.url);
/** The evidence record the capture run wrote next to the recordings it names. */
const evidenceFor = (id: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../../../change-records/T0-06a/${id}.json`, import.meta.url), "utf8"));

/** The recordings T0-06 captured in dev-live against its own candidate (draft and repair outputs), and their evidence record. */
const T0_06 = new URL("../../../packages/testing/recordings/treatment-draft.T0-06.dev-live.json", import.meta.url);
const t006Evidence = (id: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../../../change-records/T0-06/${id}.json`, import.meta.url), "utf8"));

describe("dev-live recorded proposals replay (VC5)", () => {
  it("each Generation T0-06 captured replays by (operation, step) through the fake and the unmodified treatment.draft path: the same calls, verdicts and settlement, and no altered or restyled dialogue committed", async () => {
    const data = JSON.parse(readFileSync(T0_06, "utf8")) as { evidence: string };
    const evidence = t006Evidence(data.evidence) as { cost: { generations: { generationId: string; caseId: string; outcome: string | null; reason: string | null }[] } };
    const proposals = loadRecordings(data, evidence);
    expect(proposals.length).toBeGreaterThan(0);
    expect(proposals.every((p) => p.source.kind === "dev-live")).toBe(true);
    const provider = stubProvider();
    const live = await root({ fetch: provider.fetch, fakeProposals: proposals });
    const creator = await live.ordinaryAccount();
    // A Generation's outputs are consecutive steps: its draft, then its repair when the draft was refused.
    const byGeneration = new Map<string, RecordedProposal[]>();
    for (const p of proposals) {
      if (p.source.kind === "synthetic") throw new Error("unreachable");
      byGeneration.set(p.source.generationId, [...(byGeneration.get(p.source.generationId) ?? []), p]);
    }
    let committedClean = 0;
    for (const [capturedId, recorded] of byGeneration) {
      const first = recorded[0]!.source;
      if (first.kind === "synthetic") throw new Error("unreachable");
      const generation = generationOf(await creator.draft(first.input));
      expect(generation.testProvider).toBe(true);
      expect(generation.calls.map((c) => [c.response, c.verdict])).toEqual(recorded.map((p) => [p.response, p.source.kind === "synthetic" ? null : p.source.verdict]));
      const settled = evidence.cost.generations.find((g) => g.generationId === capturedId)!;
      expect([generation.outcome!.outcome, generation.outcome!.reason]).toEqual([settled.outcome, settled.reason]);
      if (generation.outcome!.outcome === "succeeded") {
        const committed = generation.calls.at(-1)!.response!;
        expect(dialogueCheck(first.input, committed)).toEqual({ altered: false, restyled: false });
        committedClean++;
      }
    }
    expect(committedClean).toBeGreaterThan(0);
    expect(provider.sent).toHaveLength(0);
  });
});
