import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createAccounts, createBetterAuth } from "@aiuteur/accounts";
import { createApi } from "@aiuteur/api";
import { commitOutcomeSchema, draftTreatmentResultSchema, projectSchema, redeemedInvitationSchema, type DraftTreatmentResult, type GenerationRead } from "@aiuteur/contract";
import { createHistory } from "@aiuteur/history";
import { createMedia } from "@aiuteur/media";
import { shotKind } from "@aiuteur/production";
import { bootCatalogue, bootTransports, EnvironmentRefused, type CredentialHandle, type ProviderTransport } from "@aiuteur/providers";
import { realAdapter, type AdapterFetch } from "@aiuteur/providers/adapters";
import { LIVE_CATALOGUE_DATA } from "@aiuteur/providers/catalogue";
import type { Caps } from "@aiuteur/spend";
import { createPostgresScheduler, createPostgresStore, type Scope } from "@aiuteur/store";
import { sourceMaterialKind, treatmentOptionKind } from "@aiuteur/story";
import { createViews } from "@aiuteur/views";
import { createWorkflows, type Execution } from "@aiuteur/workflows";
import { characterKind } from "@aiuteur/world";
import {
  capturedProposal, FAKE_TEXT_PROFILE, FakeBlobStore, FakeMailer, FakeTransport, GP_S_PROPOSALS, rates, SYNTHETIC_CATALOGUE_DATA, TEST_PRICE_POLICY,
  testCredential, TREATMENT_DRAFT_EVAL_SET, uuidv7, type EvalCase, type RecordedProposal, type Sample,
} from "@aiuteur/testing";

/**
 * The `dev-live` composition root (Creator Ratification Record 7 §2; #226). A developer machine or orb, a local PostgreSQL,
 * the in-memory loopback BlobStore and synthetic data only. Real provider keys are read from the gitignored `.env.dev-live`
 * and reach a real transport only for the capped smoke and eval Accounts (DL7.4); every other Account is served by fakes.
 *
 * It refuses to start (EnvironmentRefused) unless `AIUTEUR_ENV=dev-live` is set explicitly (DL7.2), when any database or
 * BlobStore endpoint is not on this machine (DL7.1), when the key file has no key, or when F2 refuses what it wires.
 */
export interface DevLiveOptions {
  /** The ambient environment, passed in by the script that starts the process (R24: read nowhere else). */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The connection string for a runtime role of one database. */
  databaseUrl(role?: string): string;
  /** The gitignored key file (`.env.dev-live`). */
  readonly keyFile: string;
  /** The HTTP client the real adapter sends through (injected; a test passes a stub provider). */
  readonly fetch: AdapterFetch;
  /** The fake text provider's model output for ordinary Accounts, in step order. Default: the GP-S Treatment for every step. */
  readonly fakeProposals?: readonly RecordedProposal[];
}

const LOOPBACK = (host: string) => host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);

/**
 * DL7.1: an endpoint is local when its host is loopback, or it names a Unix socket path. An empty host is refused, because
 * the client would then take its host from ambient configuration (PGHOST) that this check cannot see; so is `hostaddr`.
 */
export function isLocalEndpoint(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.searchParams.has("hostaddr")) return false;
  const socket = parsed.searchParams.get("host");
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (socket !== null) return socket.startsWith("/") && (host === "" || LOOPBACK(host));
  return host !== "" && LOOPBACK(host);
}

/** The key the operator put in `.env.dev-live` (`LLM_PROVIDER_KEY=…`), or null. */
function readKey(path: string): string | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  const line = text.split(/\r?\n/).find((l) => /^\s*LLM_PROVIDER_KEY\s*=/.test(l));
  const value = line?.slice(line.indexOf("=") + 1).trim().replace(/^(['"])(.*)\1$/, "$2") ?? "";
  return value === "" ? null : value;
}

/** Ordinary Accounts in dev-live spend nothing (fakes), so no limit is configured for them. */
const NO_CAPS: Caps = { creator: { dailyMicros: null, monthlyMicros: null, perActionMicros: null }, ceiling: { dailyMicros: null, monthlyMicros: null } };

export async function composeDevLive(options: DevLiveOptions) {
  // DL7.2: selected only explicitly; never a default, never inferred.
  if (options.env["AIUTEUR_ENV"] !== "dev-live") throw new EnvironmentRefused([`dev-live needs AIUTEUR_ENV=dev-live set explicitly (found ${options.env["AIUTEUR_ENV"] === undefined ? "nothing" : JSON.stringify(options.env["AIUTEUR_ENV"])})`]);
  const environment = "dev-live" as const;
  // DL7.1: every database this process opens is on this machine.
  const nonLocal = [undefined, "app", "scheduler", "identity"].map((role) => options.databaseUrl(role)).filter((url) => !isLocalEndpoint(url));
  if (nonLocal.length > 0) throw new EnvironmentRefused(nonLocal.map((url) => `database endpoint ${new URL(url).host || "(ambient host)"} is not local`));
  const key = readKey(options.keyFile);
  if (key === null) throw new EnvironmentRefused([`no LLM_PROVIDER_KEY in ${options.keyFile}`]);

  const catalogue = bootCatalogue(environment, {
    offerings: [...SYNTHETIC_CATALOGUE_DATA.offerings, ...LIVE_CATALOGUE_DATA.offerings],
    ranking: SYNTHETIC_CATALOGUE_DATA.ranking,
    priceEntries: [...SYNTHETIC_CATALOGUE_DATA.priceEntries, ...LIVE_CATALOGUE_DATA.priceEntries],
  });
  const liveProfile = catalogue.offerings.find((o) => o.profile.kind === "real")!.profile;
  const live = realAdapter(liveProfile, options.fetch);
  const liveCredential = live.credential(key);
  const clock = { now: () => Date.now() };
  const ids = { uuid: randomUUID, ordered: uuidv7, token: () => randomBytes(32).toString("base64url") };
  const fake = new FakeTransport({ profile: FAKE_TEXT_PROFILE, clock, webhookSecret: randomUUID(), proposals: options.fakeProposals ?? Array.from({ length: 1_000 }, (_, i) => ({ ...GP_S_PROPOSALS[0]!, step: i + 1 })) });
  const transports: readonly ProviderTransport[] = [fake, live.transport];
  bootTransports(environment, transports);

  const blob = await FakeBlobStore.start({ clock });
  if (!isLocalEndpoint(blob.origin)) { await blob.close(); throw new EnvironmentRefused([`BlobStore endpoint ${blob.origin} is not local`]); }

  // The capped Accounts (smoke and eval) and their caps: the only route to the real transport (DL7.4).
  const capped = new Map<string, Caps>();
  const scheduler = await createPostgresScheduler(options.databaseUrl("scheduler"), { clock, ids, leaseMs: 120_000, admission: { accountInFlight: 4, providerInFlight: { [FAKE_TEXT_PROFILE.adapterId]: 100, [liveProfile.adapterId]: 2 } } });
  const execution: Execution = {
    scheduler,
    transportFor: (offeringId) => transports.find((t) => t.profile.offeringId === offeringId),
    credential: (_scope: Scope, offeringId: string): CredentialHandle | null => (offeringId === liveProfile.offeringId ? liveCredential : testCredential()),
    environment,
    caps: (scope) => capped.get(scope.accountId) ?? NO_CAPS,
    route: (scope) => (capped.has(scope.accountId) ? "capped" : "ordinary"),
  };
  const origin = "http://localhost";
  const mailer = new FakeMailer();
  const adapter = await createBetterAuth({ connectionString: options.databaseUrl("identity"), baseURL: origin, secret: randomBytes(32).toString("base64url"), clock, ids, idleSessionSeconds: 3600, absoluteSessionSeconds: 86_400 });
  const store = await createPostgresStore(options.databaseUrl("app"));
  const media = createMedia({ blob, clock, ids, maxBytes: 10 * 1024 * 1024, seconds: { view: 3600, download: 300, upload: 600 } });
  const limit = { address: { max: 1_000, windowMs: 60_000 }, email: { max: 1_000, windowMs: 60_000 } };
  const accounts = createAccounts({ ...adapter, clock, ids, invitationTtlMs: 3_600_000, operatorEmails: [], mailer, limits: { signIn: limit, recovery: limit, redemption: limit }, recoveryTtlMs: 600_000, recoveryPage: `${origin}/recover`, onMailFailure: () => undefined });
  const api = createApi({
    accounts, views: createViews(store), handleAuth: adapter.handle, origin, requestId: ids.uuid, now: () => clock.now(), clientAddress: () => "127.0.0.1",
    workflows: createWorkflows({ store, history: createHistory([sourceMaterialKind, treatmentOptionKind, characterKind, shotKind]), clock, ids, catalogue, pricePolicy: TEST_PRICE_POLICY, execution, media }),
  });

  const call = (method: "GET" | "POST", path: string, cookie: string, body?: unknown) => api.fetch(new Request(`${origin}${path}`, {
    method, headers: { origin, "content-type": "application/json", "x-aiuteur-command": "1", "idempotency-key": ids.uuid(), cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));

  /**
   * A synthetic creator through the real invitation and sign-in path. With `caps`, it is a capped Account (smoke or eval):
   * its time zone is set so its calendar periods exist, and it alone may reach the real transport.
   */
  async function account(caps: Caps | null) {
    const email = `${ids.uuid()}@dev-live.invalid`;
    const password = `${randomBytes(18).toString("base64url")}-Aa1!`;
    const token = ids.token();
    await adapter.identity.issue({ tokenHash: createHash("sha256").update(token).digest("hex"), email, at: clock.now(), expiresAt: clock.now() + 60_000, issuedBy: null, auditId: ids.uuid() });
    const redeemed = await call("POST", "/api/invitations/redeem", "", { token, email, name: caps ? "Eval account" : "Synthetic creator", password });
    const { accountId } = redeemedInvitationSchema.parse(await redeemed.json());
    const cookie = (await call("POST", "/api/auth/sign-in/email", "", { email, password })).headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
    const subject = await accounts.authenticate(new Headers({ cookie }));
    const scope = subject && await accounts.resolveScope(subject);
    if (!scope) throw new Error("the synthetic creator did not sign in");
    if (caps) {
      await store.write(scope, async (tx) => tx.putSettings({ ...await tx.settings(), timeZone: "UTC" }));
      capped.set(accountId, caps);
    }
    const studio = `/api/studios/${accountId}`;
    return {
      accountId,
      /** Paste the text into a new project and run Draft Treatment through the API: resolve, compile, admit, create, dispatch, settle. */
      async draft(text: string): Promise<DraftTreatmentResult> {
        const project = projectSchema.parse(await (await call("POST", `${studio}/projects`, cookie)).json());
        const base = `${studio}/projects/${project.projectId}`;
        const paste = commitOutcomeSchema.parse(await (await call("POST", `${base}/source-material`, cookie, { text })).json());
        if (paste.result !== "Applied") throw new Error(`paste not applied: ${paste.result}`);
        const response = await call("POST", `${base}/source-material/${paste.revision.objectId}/treatment-drafts`, cookie, {});
        return draftTreatmentResultSchema.parse(await response.json());
      },
    };
  }

  return {
    environment, catalogue, liveOffering: liveProfile, fake, store,
    /** The capped eval Account (VERIFICATION §7.2 Cost bounds): bounded by the ordinary `spend.admit` against these caps. */
    evalAccount: (caps: Caps) => account(caps),
    /** An ordinary Account: in dev-live, always served by fakes (DL7.4). */
    ordinaryAccount: () => account(null),
    async close() { await blob.close(); await scheduler.close(); await store.close(); await adapter.close(); },
  };
}
export type DevLive = Awaited<ReturnType<typeof composeDevLive>>;

/** The eval set the runner samples (VERIFICATION §7.2), handed to the capture script by this root (R19: scripts do not import `testing/`). */
export const EVAL_SET = TREATMENT_DRAFT_EVAL_SET;

/**
 * The capture and sampling runner (#226; VERIFICATION §3.5, §7.1, §7.2). Runs each eval case k times on the eval Account,
 * cheapest first, through the operation's real path, and stops on the first hard failure: a refusal before creation (the cap)
 * or a platform-configuration failure. Each raw response (draft and repair) becomes a `dev-live` recorded proposal through the
 * capture path only, as stored; the report gives the §7.1 rates with k and sample size.
 */
export async function runCapture(root: DevLive, input: { readonly cases: readonly EvalCase[]; readonly k: number; readonly caps: Caps }) {
  const eval_ = await root.evalAccount(input.caps);
  const samples: Sample[] = [];
  const proposals: RecordedProposal[] = [];
  let stopped: string | null = null;
  const ordered = [...input.cases].sort((a, b) => a.source.length - b.source.length);
  outer: for (const c of ordered) {
    for (let i = 0; i < input.k; i++) {
      const result = await eval_.draft(c.source);
      if (result.result !== "generation") {
        samples.push({ caseId: c.id, generation: null, refused: result.result });
        stopped = `refused before creation: ${result.result}`;
        break outer;
      }
      const generation: GenerationRead = result.generation;
      samples.push({ caseId: c.id, generation, refused: null });
      if (generation.testProvider) throw new Error("the eval Account was served by a fake: DL7.4 routing is broken");
      // Every model output is recorded, the repair call's too, in call order: a replay serves them as consecutive steps.
      for (const call of [...generation.calls].sort((a, b) => a.index - b.index)) {
        if (call.response !== null) proposals.push(capturedProposal({ environment: root.environment, generation, step: proposals.length + 1, sourceText: c.source, callIndex: call.index }));
      }
      const failure = generation.runs.find((r) => r.failureClass === "platform-configuration");
      if (failure) { stopped = `hard failure: ${failure.reason ?? "platform-configuration"}`; break outer; }
    }
  }
  const spentMicros = samples.reduce((n, s) => {
    const actual = s.generation?.outcome?.actual;
    return n + (actual && actual.form !== "unknown" ? actual.amountMicros : 0);
  }, 0);
  return { accountId: eval_.accountId, samples, proposals, report: rates(input.cases, samples), stopped, spentMicros };
}
