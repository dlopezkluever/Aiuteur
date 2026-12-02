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
 * real Offering served) and `loadRecordings` (a recordings file whose every response matches its stored digest) mint one,
 * so a hand-written literal cannot claim to be a recording (#226).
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
 * The capture path's writer: a recorded proposal from a Generation a real Offering served, its draft call's raw response taken
 * as stored, never edited. Refuses a Generation served by a test provider or with no response.
 */
export function capturedProposal(input: { readonly environment: "dev-live" | "staging"; readonly generation: GenerationRead; readonly step: number; readonly sourceText: string }): RecordedProposal {
  const { generation } = input;
  if (generation.testProvider) throw new Error("a test provider's output is not a recording");
  const call = generation.calls.find((c) => c.role === "draft");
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

/** Reads a recordings file back into recorded proposals. Every response must equal its stored digest, so an edited output is refused. */
export function loadRecordings(data: unknown): readonly RecordedProposal[] {
  const file = recordingsFileSchema.parse(data);
  return file.proposals.map((p) => {
    if (digest(p.response) !== p.source.responseDigest) throw new Error(`recorded proposal step ${p.step} does not match its stored digest: an edited output is not a recording`);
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
