import { createHash } from "node:crypto";
import { z } from "zod";
import { WORKFLOW_OPERATIONS, verdictSchema, type GenerationRead, type Verdict, type WorkflowOperation } from "@aiuteur/contract";
import type { FakeOutputKind } from "./fake-outputs.ts";

// Recorded proposals (VERIFICATION-AND-OBSERVABILITY §3.5): the model fake for L operations. A proposal is
// replayed by (operation id, scenario step), not by request digest, so a compiler change does not invalidate
// it; a step out of order or a missing step fails the scenario. Content-free of secrets; synthetic input only.

declare const liveBrand: unique symbol;
/**
 * Where a live proposal came from: a real model output captured in `dev-live` or on `staging` (Record 7 DL7.5) on synthetic
 * input, with that input, its model snapshot and its date. Branded: only `capturedProposal` (from a stored Generation that a
 * real Offering served) and `loadRecordings` (a recordings file each of whose proposals is listed, by Generation id, response
 * digest and input digest, in the evidence record its capture run wrote) mint one, so a hand-written literal cannot claim to
 * be a recording (#226).
 */
export interface LiveSource {
  readonly [liveBrand]: "LiveSource";
  readonly kind: "dev-live" | "staging";
  readonly profileSnapshotId: string;
  readonly capturedOn: string;
  /** The synthetic input the model answered (the Source Material text). */
  readonly input: string;
  readonly generationId: string;
  readonly requestDigest: string;
  /** sha256 of `response`: the stored output, never edited. */
  readonly responseDigest: string;
  /** The guard Verdict the capture run recorded; a replay must reach the same one. */
  readonly verdict: Verdict | null;
}

export interface RecordedProposal {
  readonly operation: WorkflowOperation;
  /** 1-based scenario step. */
  readonly step: number;
  /** The model's raw response, exactly as the operation's `validate` receives it. */
  readonly response: string;
  /** `synthetic`: authored for a deterministic case, never claimed as a §3.5 recording. Otherwise a live capture. */
  readonly source: { readonly kind: "synthetic"; readonly note: string } | LiveSource;
}

const sealed = new WeakSet<object>();
const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

function seal(source: Omit<LiveSource, typeof liveBrand>): LiveSource {
  const frozen = Object.freeze({ ...source }) as LiveSource;
  sealed.add(frozen);
  return frozen;
}

/**
 * The capture path's writer: a recorded proposal from a Generation a real Offering served, one call's raw response (the draft
 * call by default, or the call with `callIndex`, such as the repair call) taken as stored, never edited. Refuses a Generation
 * served by a test provider or a call with no response.
 */
export function capturedProposal(input: { readonly environment: "dev-live" | "staging"; readonly generation: GenerationRead; readonly step: number; readonly sourceText: string; readonly callIndex?: number }): RecordedProposal {
  const { generation } = input;
  if (generation.testProvider) throw new Error("a test provider's output is not a recording");
  const call = generation.calls.find((c) => (input.callIndex === undefined ? c.role === "draft" : c.index === input.callIndex));
  if (!call || call.response === null) throw new Error("the Generation has no recorded response");
  return {
    operation: generation.operation, step: input.step, response: call.response,
    source: seal({
      kind: input.environment, profileSnapshotId: generation.effectiveModel.profileSnapshotId, capturedOn: generation.createdAt.slice(0, 10),
      input: input.sourceText, generationId: generation.generationId, requestDigest: call.requestDigest, responseDigest: digest(call.response), verdict: call.verdict,
    }),
  };
}

const recordingSchema = z.strictObject({
  operation: z.enum(WORKFLOW_OPERATIONS),
  step: z.int().min(1),
  response: z.string(),
  source: z.strictObject({
    kind: z.enum(["dev-live", "staging"]), profileSnapshotId: z.string().min(1), capturedOn: z.iso.date(), input: z.string().min(1),
    generationId: z.uuidv7(), requestDigest: z.string().min(1), responseDigest: z.string().min(1), verdict: verdictSchema.nullable(),
  }),
});
/** A recordings file as the capture runner writes it. */
export const recordingsFileSchema = z.strictObject({ evidence: z.string().min(1), proposals: z.array(recordingSchema).min(1) });

/**
 * The part of a content-free evidence record (VERIFICATION §3.4) that binds recordings to the run that captured them: the
 * capture script writes one (Generation id, response digest, input digest) entry per proposal it stored. The input is bound too,
 * because the dialogue guards judge a response against the input it answered.
 */
export const captureEvidenceSchema = z.object({
  id: z.string().min(1),
  captured: z.array(z.strictObject({ step: z.int().min(1), generationId: z.uuidv7(), responseDigest: z.string().min(1), inputDigest: z.string().min(1) })).min(1),
});

/**
 * Reads a recordings file back into recorded proposals, bound to the evidence record the same capture run wrote. A proposal is
 * refused when its response does not match its digest (an edited output), when its (Generation id, response digest) pair is
 * not in that evidence record (a forgery, even with its digest recomputed), or when its synthetic input's digest is not the one
 * that evidence record lists for it (an edited input). A file-based scheme cannot do more: forging a
 * recording now also needs an edit to the evidence record, which review sees.
 */
export function loadRecordings(data: unknown, evidence: unknown): readonly RecordedProposal[] {
  const file = recordingsFileSchema.parse(data);
  const record = captureEvidenceSchema.parse(evidence);
  if (record.id !== file.evidence) throw new Error(`the recordings file names evidence record ${file.evidence}, not ${record.id}`);
  const listed = new Map(record.captured.map((c) => [`${c.generationId}|${c.responseDigest}`, c.inputDigest]));
  return file.proposals.map((p) => {
    if (digest(p.response) !== p.source.responseDigest) throw new Error(`recorded proposal step ${p.step} does not match its stored digest: an edited output is not a recording`);
    const inputDigest = listed.get(`${p.source.generationId}|${p.source.responseDigest}`);
    if (inputDigest === undefined) throw new Error(`recorded proposal step ${p.step} is not in evidence record ${record.id}: only the capture run writes a recording`);
    if (digest(p.source.input) !== inputDigest) throw new Error(`recorded proposal step ${p.step}: its input is not the one evidence record ${record.id} lists`);
    return { operation: p.operation, step: p.step, response: p.response, source: seal(p.source) };
  });
}

/** Proposals belong to text fakes only, run in step order 1, 2, 3 …, and a live source must come from the capture path. */
export function validateProposals(kind: FakeOutputKind, proposals: readonly RecordedProposal[]): readonly RecordedProposal[] {
  if (kind !== "text" && proposals.length > 0) throw new Error("recorded proposals are model output for a text fake only");
  proposals.forEach((proposal, index) => {
    if (proposal.step !== index + 1) throw new Error(`recorded proposal steps must run 1, 2, 3 …; found ${proposal.step} at position ${index + 1}`);
    if (proposal.source.kind !== "synthetic" && !sealed.has(proposal.source)) throw new Error(`recorded proposal step ${proposal.step} claims ${proposal.source.kind} but was not captured: only the capture path writes a live source`);
  });
  return proposals;
}
