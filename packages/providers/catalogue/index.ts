import type { Evidence, ProfileContent } from "../src/profile.ts";

// Catalogue data for real Offerings (PROVIDERS-AND-MODELS §3, §14; an R9 home). Reviewed operator data, loaded through
// `loadCatalogue`. One text Offering for dev-live evidence (#226, Record 7 §2). Only the dev-live composition root loads this
// file, and there only a capped smoke or eval Account sees real Offerings (DL7.4); no production chain names it.

const docs: Evidence = { kind: "documented", source: "https://ai.google.dev/gemini-api/docs/models (models list API: input 1,048,576, output 65,536 tokens)", fetchedOn: "2026-12-02" };
const pricing: Evidence = { kind: "documented", source: "https://ai.google.dev/gemini-api/docs/pricing (Gemini 2.5 Flash-Lite, paid tier; output includes thinking tokens)", fetchedOn: "2026-12-02" };
const api: Evidence = { kind: "documented", source: "https://ai.google.dev/api/generate-content (synchronous generateContent; usageMetadata; no idempotency key; errors by status)", fetchedOn: "2026-12-02" };
const assumed: Evidence = { kind: "assumed", reviewer: "T0-06a", reason: "Not documented as a fixed value; read conservatively until a dev-live probe verifies it (#108)" };
const none = (evidence: Evidence) => ({ state: "declared-none", evidence }) as const;
const unknown = { state: "unknown" } as const;

export const LIVE_TEXT_PROFILE_CONTENT: ProfileContent = {
  offeringId: "live-text-1",
  modelId: "live-text-1-model",
  family: "text",
  adapterId: "live-text-http",
  dialect: { id: "neutral-text", version: 1 },
  kind: "real",
  tier: "flash-lite",
  stability: { state: "declared", value: "stable", evidence: docs },
  shutdownOn: unknown,
  successorModelId: unknown,
  operationClasses: ["text.create", "text.check"],
  operations: { state: "declared", value: ["generate"], evidence: api },
  inputModes: unknown,
  referenceConstraints: unknown,
  referenceBinding: unknown,
  duration: none(api),
  extension: none(api),
  output: none(api),
  audio: {
    native: none(api), dialogueFromText: unknown, lipSyncDocumented: unknown, languages: unknown, drivingAudio: none(api), voiceReferences: none(api), speech: none(api),
    voiceSources: none(api), voiceSourceRequirement: none(api), voiceDesign: none(api), deleteVoice: none(api), lipSyncSubjects: none(api), timingOutput: none(api),
  },
  text: { structuredOutput: { state: "declared", value: "schema-constrained", evidence: api }, imageInput: unknown },
  controls: { seed: unknown, negativePrompt: none(api), tunables: unknown, rewrites: none(api), echoesPrompt: { state: "declared", value: false, evidence: api } },
  limits: {
    // UTF-8 bytes bound tokens from above for this tokeniser (PROVIDERS §4.1): the count never under-estimates.
    prompt: { state: "declared", value: { unit: "tokens", counter: "utf8-bytes", max: 1_048_576, margin: 1_024 }, evidence: docs },
    output: { state: "declared", value: { unit: "tokens", max: 65_536 }, evidence: docs },
    requestBytes: unknown,
    policyNotes: unknown,
  },
  cost: {
    billedQuantity: { state: "declared", value: { rule: "text-tokens", counter: "utf8-bytes", outputMaxParameter: "maxOutputTokens", outputMin: 0 }, evidence: pricing },
    actualCostReported: { state: "declared", value: true, evidence: api },
  },
  runBehaviour: {
    idempotentSubmission: { state: "declared", value: "neither", evidence: api },
    completionSignal: { state: "declared", value: { webhook: "none", pollMinIntervalMs: 0, maxRuntimeMs: 120_000 }, evidence: assumed },
    cancellation: { state: "declared", value: "none", evidence: api },
    outputRetention: none(api),
    billingOnCancel: { state: "declared", value: "maybe", evidence: assumed },
    errorMapping: {
      state: "declared",
      value: [
        { providerCode: "INVALID_ARGUMENT", failureClass: "permanent-input", billed: "no" },
        { providerCode: "FAILED_PRECONDITION", failureClass: "platform-configuration", billed: "no" },
        { providerCode: "PERMISSION_DENIED", failureClass: "platform-configuration", billed: "no" },
        { providerCode: "NOT_FOUND", failureClass: "platform-configuration", billed: "no" },
        { providerCode: "RESOURCE_EXHAUSTED", failureClass: "transient-unbilled", billed: "no" },
        { providerCode: "UNAVAILABLE", failureClass: "transient-unbilled", billed: "no" },
        { providerCode: "INTERNAL", failureClass: "transient-maybe-billed", billed: "maybe" },
        { providerCode: "DEADLINE_EXCEEDED", failureClass: "transient-maybe-billed", billed: "maybe" },
      ],
      evidence: api,
    },
  },
  knownLimitations: none(api),
};

/** Raw Catalogue data for the real Offerings, as an operator's reviewed file holds it. */
export const LIVE_CATALOGUE_DATA = {
  offerings: [{ status: "active", profile: LIVE_TEXT_PROFILE_CONTENT }],
  ranking: {},
  priceEntries: [
    { offeringId: "live-text-1", operationClass: "text.create", unit: "input-token", per: 1_000_000, priceMicros: 100_000, confirmedOn: "2026-12-02", source: "published" },
    { offeringId: "live-text-1", operationClass: "text.create", unit: "output-token", per: 1_000_000, priceMicros: 400_000, confirmedOn: "2026-12-02", source: "published" },
  ],
} as const;
