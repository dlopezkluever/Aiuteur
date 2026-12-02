import type { JobId } from "@aiuteur/contract";
import { billedQuantities, classifyProviderError, type ProfileSnapshot } from "../profile.ts";
import type {
  CancelResult, CredentialHandle, FetchResult, LookupResult, NeutralStatus, ObserveResult, OperationReference, ProviderTransport,
  RenderedRequest, ReportedCost, SubmitInput, SubmitResult, WireCapture,
} from "../transport.ts";

// The smallest real text adapter (#226; PROVIDERS-AND-MODELS §7.2): Google's Gemini API `generateContent`, synchronous, one
// Offering per wire model. It transports the recorded Rendered request and maps the answer into the neutral vocabulary. It
// never picks a model, builds content, retries, or reads a key or the environment: the key arrives inside an opaque
// CredentialHandle minted at the composition root, and `fetch` is injected.

/** The wire model each Offering of this adapter sends to. Vendor names stay here and in Catalogue data (R9). */
const WIRE_MODELS: Readonly<Record<string, string>> = Object.freeze({ "live-text-1": "gemini-2.5-flash-lite" });
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

/** The parameters of the Rendered request this adapter can carry, and where each goes on the wire. */
const PARAMETERS: Readonly<Record<string, "maxOutputTokens">> = Object.freeze({ maxOutputTokens: "maxOutputTokens" });

const keys = new WeakMap<CredentialHandle, string>();
/** Wraps a key read by the composition root into an opaque, unserialisable handle; only this adapter can read it back. */
export function liveTextCredential(key: string): CredentialHandle {
  if (key.trim() === "") throw new Error("empty provider key");
  const handle = Object.freeze({ toJSON: () => "[credential]" }) as unknown as CredentialHandle;
  keys.set(handle, key);
  return handle;
}

type Fetch = (input: string, init: { method: string; headers: Record<string, string>; body: Uint8Array }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

interface WireResponse {
  readonly responseId?: string;
  readonly candidates?: readonly { readonly content?: { readonly parts?: readonly { readonly text?: string; readonly thought?: boolean }[] }; readonly finishReason?: string }[];
  readonly promptFeedback?: { readonly blockReason?: string };
  readonly usageMetadata?: { readonly promptTokenCount?: number; readonly candidatesTokenCount?: number; readonly thoughtsTokenCount?: number };
  readonly error?: { readonly code?: number; readonly status?: string; readonly message?: string };
}

/** Finish reasons that end a run with text the operation's guards then judge. MAX_TOKENS is truncated, still an answer. */
const ANSWERED = new Set(["STOP", "MAX_TOKENS"]);
/** Finish reasons that are the provider's safety or policy refusal; the call consumed tokens, so it is billed. */
const REFUSED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]);

export class LiveTextTransport implements ProviderTransport<"real"> {
  readonly kind = "real" as const;
  readonly profile: ProfileSnapshot & { readonly kind: "real" };
  readonly #fetch: Fetch;
  readonly #model: string;

  constructor(options: { readonly profile: ProfileSnapshot; readonly fetch: Fetch }) {
    if (options.profile.kind !== "real") throw new Error("a real adapter needs a real profile snapshot");
    const model = WIRE_MODELS[options.profile.offeringId];
    if (model === undefined) throw new Error(`no wire model for Offering ${options.profile.offeringId}`);
    this.profile = options.profile as ProfileSnapshot & { readonly kind: "real" };
    this.#fetch = options.fetch;
    this.#model = model;
  }

  /** Package P1: the body is exactly the Rendered request's text parts in order and its declared parameters, nothing added. */
  wireCapture(request: RenderedRequest): WireCapture {
    if (request.mediaParts.length > 0) throw new Error("this adapter carries text only");
    const generationConfig: Record<string, string | number | boolean> = {};
    for (const [name, value] of Object.entries(request.parameters)) {
      const field = PARAMETERS[name];
      if (field === undefined) throw new Error(`parameter ${name} has no wire field`);
      generationConfig[field] = value;
    }
    const body = { contents: [{ role: "user", parts: request.textParts.map((part) => ({ text: part.text })) }], generationConfig };
    return { contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(body)) };
  }

  billedQuantity(request: RenderedRequest) {
    const rule = this.profile.cost.billedQuantity;
    if (rule.state !== "declared") throw new RangeError("no billed-quantity rule");
    return billedQuantities(rule.value, request);
  }

  async submit({ request, credential, idempotencyKey }: SubmitInput): Promise<SubmitResult> {
    const key = keys.get(credential);
    if (key === undefined) return { outcome: "refused", failureClass: "platform-configuration", billed: "no", providerReason: "credential-not-for-this-adapter" };
    const wire = this.wireCapture(request.request);
    let status: number;
    let text: string;
    try {
      const response = await this.#fetch(`${ENDPOINT}/${this.#model}:generateContent`, { method: "POST", headers: { "content-type": wire.contentType, "x-goog-api-key": key }, body: wire.body });
      status = response.status;
      text = await response.text();
    } catch {
      // The request may or may not have reached the provider: never assume it did not (JOB-LIFECYCLE §5.2).
      return { outcome: "unconfirmed" };
    }
    let parsed: WireResponse;
    try { parsed = JSON.parse(text) as WireResponse; } catch { parsed = {}; }
    if (status < 200 || status >= 300 || parsed.error) {
      const code = parsed.error?.status ?? `HTTP_${status}`;
      return { outcome: "refused", ...classifyProviderError(this.profile.runBehaviour.errorMapping, code), providerReason: `${code}: ${parsed.error?.message ?? ""}`.trim() };
    }
    const operation = (parsed.responseId ? `resp:${parsed.responseId}` : `job:${idempotencyKey}`) as OperationReference;
    const usage = parsed.usageMetadata;
    const reported: readonly ReportedCost[] | null = usage?.promptTokenCount === undefined ? null
      : [{ unit: "input-token", amount: usage.promptTokenCount }, { unit: "output-token", amount: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0) }];
    const candidate = parsed.candidates?.[0];
    const finish = candidate?.finishReason ?? (parsed.promptFeedback?.blockReason ? "PROMPT_BLOCKED" : "NONE");
    const done = (s: Extract<NeutralStatus, { status: "succeeded" | "failed" }>): SubmitResult => ({ outcome: "completed", operation, status: s });
    if (ANSWERED.has(finish)) {
      const answer = (candidate?.content?.parts ?? []).filter((p) => p.thought !== true).map((p) => p.text ?? "").join("");
      return done({ status: "succeeded", outputs: [], text: answer, echoedPrompt: null, effectiveSeed: null, reportedCost: reported });
    }
    if (REFUSED.has(finish) || finish === "PROMPT_BLOCKED") return done({ status: "failed", failureClass: "provider-safety-refusal", billed: "maybe", reason: `finish:${finish}` });
    return done({ status: "failed", failureClass: "unknown", billed: "maybe", reason: `finish:${finish}` });
  }

  // A synchronous text model: nothing to observe, cancel, look up or fetch after the call returns.
  async observe(): Promise<ObserveResult> { return { outcome: "rejected", reason: "malformed" }; }
  async cancel(): Promise<CancelResult> { return { outcome: "cannot-cancel", billing: "maybe" }; }
  async lookup(_input: { readonly credential: CredentialHandle; readonly correlationId: JobId }): Promise<LookupResult> { return { outcome: "unsupported" }; }
  async fetch(): Promise<FetchResult> { return { outcome: "not-found" }; }
}
