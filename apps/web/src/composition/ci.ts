import { randomBytes, randomUUID } from "node:crypto";
import { createAccounts, createBetterAuth } from "@aiuteur/accounts";
import { createApi } from "@aiuteur/api";
import { createHistory } from "@aiuteur/history";
import { createPostgresScheduler, createPostgresStore } from "@aiuteur/store";
import { sourceMaterialKind, treatmentOptionKind } from "@aiuteur/story";
import { createMedia } from "@aiuteur/media";
import { characterKind } from "@aiuteur/world";
import { shotKind } from "@aiuteur/production";
import { createViews } from "@aiuteur/views";
import { createWorkflows, type Execution } from "@aiuteur/workflows";
import { FAKE_TEXT_PROFILE, FakeBlobStore, FakeMailer, FakeTransport, syntheticCatalogue, TEST_PRICE_POLICY, testCredential, uuidv7, type RecordedProposal } from "@aiuteur/testing";

/** CI-only: every cap explicitly unlimited, so the browser path is not a second spend-policy test. Not a production default; the spec fixes none. */
const CI_CAPS: ReturnType<Execution["caps"]> = {
  creator: { dailyMicros: null, monthlyMicros: null, perActionMicros: null },
  ceiling: { dailyMicros: null, monthlyMicros: null },
};

/**
 * The CI composition root of `web` (R19: the only place besides tests that wires doubles; R24: where configuration is
 * chosen). Real Postgres under the three runtime roles, the real API, the fake mailer, the fake text provider and the
 * in-memory BlobStore (OPERATIONAL-BASELINE §6), whose signed URLs a browser fetches over loopback.
 * `databaseUrl(role)` is the connection string for a runtime role of one database. `proposals` is the text fake's model output
 * in scenario-step order (VERIFICATION §3.5); `caps` replaces the unlimited CI caps for a browser step that tests a refusal.
 */
export async function composeCi(options: { databaseUrl(role?: string): string; origin: string; proposals?: readonly RecordedProposal[]; caps?: Execution["caps"] }) {
  const clock = { now: () => Date.now() };
  const ids = { uuid: randomUUID, ordered: uuidv7, token: () => randomBytes(32).toString("base64url") };
  const mailer = new FakeMailer();
  const adapter = await createBetterAuth({ connectionString: options.databaseUrl("identity"), baseURL: options.origin, secret: "synthetic-ci-only-secret-with-more-than-32-characters", clock, ids, idleSessionSeconds: 3600, absoluteSessionSeconds: 86_400 });
  const store = await createPostgresStore(options.databaseUrl("app"));
  const scheduler = await createPostgresScheduler(options.databaseUrl("scheduler"), { clock, ids, leaseMs: 60_000, admission: { accountInFlight: 100, providerInFlight: { [FAKE_TEXT_PROFILE.adapterId]: 1_000 } } });
  const transport = new FakeTransport({ profile: FAKE_TEXT_PROFILE, clock, webhookSecret: "synthetic-webhook-secret", proposals: options.proposals ?? [] });
  const execution: Execution = { scheduler, transportFor: (offeringId) => (offeringId === transport.profile.offeringId ? transport : undefined), credential: () => testCredential(), environment: "local", caps: options.caps ?? (() => CI_CAPS), route: () => "ordinary" };
  const blob = await FakeBlobStore.start({ clock });
  // Signed-URL lifetimes (PERSISTENCE §7.3 tuning: about an hour to view, minutes to download or upload) and the upload cap.
  const media = createMedia({ blob, clock, ids, maxBytes: 10 * 1024 * 1024, seconds: { view: 3600, download: 300, upload: 600 } });
  const window = 60_000;
  // Generous: one browser, one address. The limits themselves are exercised by T0-02's suite.
  const limit = { address: { max: 1_000, windowMs: window }, email: { max: 1_000, windowMs: window } };
  const accounts = createAccounts({ ...adapter, clock, ids, invitationTtlMs: 3_600_000, operatorEmails: [], mailer, limits: { signIn: limit, recovery: limit, redemption: limit }, recoveryTtlMs: 600_000, recoveryPage: `${options.origin}/recover`, onMailFailure: () => undefined });
  const api = createApi({
    accounts, views: createViews(store), workflows: createWorkflows({ store, history: createHistory([sourceMaterialKind, treatmentOptionKind, characterKind, shotKind]), clock, ids, catalogue: syntheticCatalogue(), pricePolicy: TEST_PRICE_POLICY, execution, media }),
    handleAuth: adapter.handle, origin: options.origin, requestId: ids.uuid, now: () => clock.now(),
    // One local test browser: the trusted edge a deployment would provide does not exist here.
    clientAddress: () => "127.0.0.1",
  });
  return {
    fetch: (request: Request) => api.fetch(request),
    /** Test seam: the invitation the operator would have issued. */
    identity: adapter.identity,
    ids, clock, mailer, blob,
    /** Test seam: what the fake text provider was sent (the wire capture, Package P1). */
    transport,
    async close() { await blob.close(); await scheduler.close(); await store.close(); await adapter.close(); },
  };
}
