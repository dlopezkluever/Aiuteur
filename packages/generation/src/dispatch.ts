import { renderedRequestSchema, resolvedInputsSchema, verdictSchema, type ActualCost, type Billed, type Environment, type Estimate, type FailureClass, type FitReport, type GenerationId, type JobId, type ObjectId, type ProjectId, type RenderedRequest, type Verdict } from "@aiuteur/contract";
import { repairRequest, requestDigest, type ResolvedInputs } from "@aiuteur/compiler";
import { g7Provenance, passed } from "@aiuteur/guards";
import type { History } from "@aiuteur/history";
import { LeaseLost, type Jobs } from "@aiuteur/jobs";
import { gate, priceEntries, type AccountRoute, type Catalogue, type CredentialHandle, type PriceEntry, type ProviderTransport, type ReportedCost } from "@aiuteur/providers";
import { admissionLookback, admitFurtherRun, derivedQuantities, estimate, runCounted, settleActual, upperBound, upperBoundMicros, type Caps, type PricePolicy, type RunQuantities } from "@aiuteur/spend";
import type { Clock, GenerationRow, Ids, JobRow, Leased, ReadTx, Scope, Store, WriteTx } from "@aiuteur/store";

/** What an operation supplies to settle its output (FC6: `validate` and `attach`); `generation` runs them inside the settling transaction. */
export interface OperationSettler<P> {
  /** G1 to G3 over the raw response and the inputs the Generation read: pure. `proposal` is set only when every guard passed. */
  validate(response: string, inputs: ResolvedInputs): { readonly verdict: Verdict; readonly proposal: P | null };
  /** The current state of what the Generation read, in the settling transaction (null when it is gone). */
  current(rtx: ReadTx, scope: Scope, projectId: ProjectId, inputs: ResolvedInputs): Promise<ResolvedInputs | null>;
  /** G4: is the base the Generation read still current? A changed base is HELD, never applied. */
  base(inputs: ResolvedInputs, current: ResolvedInputs | null): Verdict;
  /** Pure: the validated proposal as an AttachPlan for `history.commit` (never selects, approves or accepts). */
  attach(proposal: P, generationId: GenerationId, newId: () => string): { readonly kind: string; readonly body: unknown };
}

export type DispatchOutcome =
  | { readonly result: "settled"; readonly generationId: GenerationId }
  /** Accepted by an asynchronous provider, or the repair run is queued: a worker observes it (T0b). */
  | { readonly result: "in-progress"; readonly generationId: GenerationId }
  /** The F3 gate refused before any send; the Generation settled failed and nothing reached the provider. */
  | { readonly result: "refused"; readonly generationId: GenerationId; readonly clause: string };

export interface DispatchOptions {
  readonly store: Store;
  readonly history: History;
  readonly jobs: Jobs;
  readonly catalogue: Catalogue;
  /** The adapter for an Offering (composition root). */
  readonly transportFor: (offeringId: string) => ProviderTransport | undefined;
  /** The credential seam (EI9): a handle for this Account and Offering, or null. */
  readonly credential: (scope: Scope, offeringId: string) => CredentialHandle | null;
  /** Injected (build rule R24): read only at composition roots. */
  readonly environment: Environment;
  /** Whether an Account is a capped smoke or eval Account, the only route to a real transport in dev-live and staging (Record 7 DL7.4). */
  readonly route: (scope: Scope) => AccountRoute;
  readonly clock: Clock;
  readonly ids: Ids;
  /** The staleness policy the creating estimate used (BUSINESS §4.3): a run's conservative exposure widens by the same rule. */
  readonly pricePolicy: PricePolicy;
  /** The creator caps and hidden ceiling the creating `spend.admit` used: the automatic repair run is admitted against them too. */
  readonly caps: (scope: Scope) => Caps;
}

type Failure = { failureClass: FailureClass; billed: Billed; reason: string; operationRef: string | null };
type Quantities = readonly { readonly unit: ReportedCost["unit"]; readonly amount: number }[];

/**
 * The single dispatch path (MODULE §3.3; build rule R5: the only caller of `submit`). For a claimed Job it writes the
 * submission intent (queued → submitting) before any call, sends the Rendered request recorded for that run through the F3
 * gate, and settles in ONE transaction: the operation's attach through `history.commit`, the call log, the run history, the
 * actual cost set once, the Job's terminal state and the outbox events (JOB-LIFECYCLE §11).
 *
 * Run 1 sends the Generation's stored request. When G1 to G3 refuse its answer and the base it read is still current, run 1
 * settles and the one bounded repair is run 2 of the same Generation (AI-map §5; JOB-LIFECYCLE §5): a real Job with its own id
 * (the provider key), claimed through the Scheduler and dispatched here. Its request is rebuilt from the stored draft call.
 */
export function createDispatch(options: DispatchOptions) {
  const { store, history, jobs, catalogue, clock, ids } = options;
  const iso = () => new Date(clock.now()).toISOString();

  async function settleFailed(wtx: WriteTx, lease: Leased, generation: GenerationRow, job: JobRow, from: "queued" | "submitting", failure: Failure, cost: ActualCost, counted: number, generationReason: string = failure.reason) {
    await jobs.settle(wtx, lease, from, "failed", failure, async () => {
      await wtx.insertRun({ generationId: generation.generationId, jobId: lease.jobId, projectId: generation.projectId, run: job.run, state: "failed", ...failure, countedMicros: counted, createdAt: iso() });
      await wtx.insertSettlement({ generationId: generation.generationId, projectId: generation.projectId, outcome: "failed", reason: generationReason, actual: cost, outputs: [], settledAt: iso() });
      await wtx.appendEvent({ type: "generation.settled", generationId: generation.generationId, outcome: "failed", occurredAt: iso() });
    });
  }

  /**
   * The Generation's actual cost over every run billed `yes` (BUSINESS §4.4): each earlier run is priced from its own call (its
   * own Rendered request, reported quantities and answer), plus the run now settling. Maybe-billed runs are not here; the cap
   * check counts them from the run history.
   */
  async function spent(wtx: ReadTx, generation: GenerationRow, below: number, current: { request: RenderedRequest; response: string | null; reported: Quantities | null } | null, prices: readonly PriceEntry[], billed: Billed) {
    const rule = catalogue.offerings.find((o) => o.profile.offeringId === (generation.effectiveModel as { offeringId: string }).offeringId)?.profile.cost.billedQuantity ?? { state: "unknown" as const };
    const runs = await wtx.runs(generation.generationId);
    const parts: RunQuantities[] = [];
    for (const c of (await wtx.calls(generation.generationId)).filter((call) => call.index < below)) {
      if (runs.find((r) => r.jobId === c.jobId)?.billed !== "yes") continue;
      const request = renderedRequestSchema.parse(c.renderedRequest ?? generation.renderedRequest);
      parts.push({ reported: c.reportedCost as Quantities | null, derived: derivedQuantities(rule as never, request, c.response) });
    }
    if (current !== null && billed === "yes") parts.push({ reported: current.reported, derived: derivedQuantities(rule as never, current.request, current.response) });
    return settleActual(parts, prices, billed);
  }

  async function dispatch<P>(scope: Scope, lease: Leased, operation: OperationSettler<P>): Promise<DispatchOutcome> {
    if (lease.accountId !== scope.accountId) throw new Error("the lease belongs to another Account");
    const effectiveOf = (g: GenerationRow) => g.effectiveModel as { offeringId: string; profileSnapshotId: string };
    // Write-ahead intent: the Job is `submitting` before the provider is called (JOB-LIFECYCLE §3).
    const record = await store.write(scope, async (wtx) => {
      const job = await wtx.job(lease.jobId);
      const generation = job && await wtx.generation(job.generationId);
      if (!job || !generation) throw new LeaseLost(lease.jobId);
      // Past the admission deadline: fail with the deadline's reason, never submit (RUNTIME §4.2 tick; JOB-LIFECYCLE §2).
      if (job.state === "queued" && job.deadlineAt !== null && Date.parse(job.deadlineAt) <= clock.now()) {
        const prices = priceEntries(catalogue, effectiveOf(generation).offeringId, generation.operationClass);
        await settleFailed(wtx, lease, generation, job, "queued", { failureClass: "transient-unbilled", billed: "no", reason: "queue_timeout", operationRef: null }, await spent(wtx, generation, job.run, null, prices, "no"), 0);
        return { expired: generation.generationId } as const;
      }
      if (!await jobs.transition(wtx, lease, "queued", "submitting")) throw new LeaseLost(lease.jobId);
      return { job, generation };
    });
    if ("expired" in record) return { result: "settled", generationId: record.expired };
    const { job, generation } = record;
    const generationId = generation.generationId;
    const stored = renderedRequestSchema.parse(generation.renderedRequest);
    // P1: what is sent is the stored request, identified by its stored digest.
    if (requestDigest(stored) !== generation.requestDigest) throw new Error("stored Rendered request does not match its digest");
    const effective = effectiveOf(generation);
    const offering = catalogue.offerings.find((o) => o.profile.offeringId === effective.offeringId);
    const transport = options.transportFor(effective.offeringId);
    const credential = options.credential(scope, effective.offeringId);
    const prices = priceEntries(catalogue, effective.offeringId, generation.operationClass);
    const inputs = resolvedInputsSchema.parse(generation.resolvedInputs) as ResolvedInputs;

    // What this run sends. Run 1: the Generation's request. Run 2: the repair request, rebuilt from the refused draft call.
    let outgoing: { request: RenderedRequest; digest: string; fit: FitReport; expected: string | null };
    let priorReason: string | null = null;
    if (job.run === 1) outgoing = { request: stored, digest: generation.requestDigest, fit: generation.fitReport as FitReport, expected: generation.expectedDigest };
    else {
      const first = (await store.read(scope, (rtx) => rtx.calls(generationId))).find((c) => c.index === 1);
      const refused = verdictSchema.safeParse(first?.verdict);
      if (!first || first.response === null || !refused.success || refused.data.pass !== false || !offering) throw new Error("a repair run needs the refused draft call");
      const repair = repairRequest(stored, offering.profile, first.response, refused.data, generation.fitReport as FitReport);
      outgoing = { request: repair.request, digest: requestDigest(repair.request), fit: repair.fit, expected: null };
      priorReason = `rejected:${refused.data.guard}:${refused.data.reason}`;
    }
    const call = (wtx: WriteTx, operationRef: string | null, response: string | null, verdict: Verdict | null, cost: Quantities | null) =>
      wtx.insertCall({ generationId, index: job.run, projectId: generation.projectId, role: job.run === 1 ? "draft" : "repair", jobId: lease.jobId, requestDigest: outgoing.digest, renderedRequest: job.run === 1 ? null : outgoing.request, operationRef, response, verdict, reportedCost: cost, createdAt: iso() });

    // What THIS run counts toward committed spend, from its own request and answer (BUSINESS §5.3); written with the run.
    const rule = offering?.profile.cost.billedQuantity ?? { state: "unknown" as const };
    // A run's exposure is the bound admitted for it: the creating estimate for run 1, the bound stored on the repair Job for run 2.
    // It is never recomputed at settlement, so a price that ages past the widening threshold during the run cannot make a run
    // count more than its admission tested. Only a later run with no recorded bound (none exists today) is recomputed.
    const admittedUpper = job.run === 1 ? upperBound(generation.estimate as Estimate) : job.admittedMicros;
    const countedNow = (billed: Billed, response: string | null, reported: Quantities | null): number => {
      const upper = admittedUpper ?? upperBoundMicros({ request: outgoing.request, digest: outgoing.digest, rule: rule as never, entries: prices, today: iso().slice(0, 10), policy: options.pricePolicy }) ?? upperBound(generation.estimate as Estimate);
      if (upper === null) throw new Error("a run's upper bound cannot be determined");
      return runCounted({ billed, reported, derived: derivedQuantities(rule as never, outgoing.request, response), upperMicros: upper }, prices);
    };

    // F3 runs immediately before every send, over the request this run sends and its digest.
    const verdict = gate({
      operationClass: generation.operationClass, status: offering?.status,
      snapshot: { recorded: effective.profileSnapshotId, catalogue: offering?.profile.snapshotId, transport: transport?.profile.snapshotId ?? "" },
      credential, fit: outgoing.fit, digest: { expected: outgoing.expected, recorded: outgoing.digest },
      estimate: generation.estimate as never, estimateConfirmed: false, environment: options.environment, transportKind: transport?.kind ?? "real", route: options.route(scope),
    });
    if (verdict.result === "refused" || !transport || !credential) {
      const reason = verdict.result === "refused" ? `gate:${verdict.clause}:${verdict.reason}` : "gate:transport:absent";
      await store.write(scope, async (wtx) => settleFailed(wtx, lease, generation, job, "submitting", { failureClass: verdict.result === "refused" ? verdict.failureClass : "platform-configuration", billed: "no", reason, operationRef: null },
        await spent(wtx, generation, job.run, null, prices, "no"), 0, priorReason ?? reason));
      return { result: "refused", generationId, clause: verdict.result === "refused" ? verdict.clause : "status" };
    }

    const sent = await transport.submit({ request: { digest: outgoing.digest, request: outgoing.request }, credential, idempotencyKey: lease.jobId, generationId });
    if (sent.outcome === "accepted") {
      await store.write(scope, async (wtx) => {
        if (!await jobs.transition(wtx, lease, "submitting", "running", { operationRef: sent.operation })) throw new LeaseLost(lease.jobId);
      });
      await jobs.release(lease);
      return { result: "in-progress", generationId };
    }
    // A refusal or lost response of run 1 leaves no call (as before); every repair invocation is on the call log.
    const failedRun = async (failure: Failure, reported: Quantities | null, logged: boolean) => {
      await store.write(scope, async (wtx) => {
        if (logged || job.run > 1) await call(wtx, failure.operationRef, null, null, reported);
        await settleFailed(wtx, lease, generation, job, "submitting", failure, await spent(wtx, generation, job.run, { request: outgoing.request, response: null, reported }, prices, failure.billed), countedNow(failure.billed, null, reported), priorReason ?? failure.reason);
      });
      return { result: "settled", generationId } as const;
    };
    if (sent.outcome === "refused") return failedRun({ failureClass: sent.failureClass, billed: sent.billed, reason: sent.providerReason, operationRef: null }, null, false);
    if (sent.outcome === "unconfirmed") return failedRun({ failureClass: "unknown", billed: "maybe", reason: "submission_unconfirmed", operationRef: null }, null, false);

    // Completed inline (the text fast path).
    const status = sent.status;
    const operationRef = sent.operation;
    if (status.status === "failed") return failedRun({ failureClass: status.failureClass, billed: status.billed, reason: status.reason, operationRef }, null, true);
    const reported = status.reportedCost;
    const text = status.text ?? "";
    const checked = operation.validate(text, inputs);

    // The one bounded repair: only for a G1 to G3 refusal, only while the base the draft read is still current. A result that
    // belongs on the HELD path never costs another call. Run 1 settles; run 2 is a new Job of the same Generation.
    // The creator's approval covers one billable run (JOB-LIFECYCLE §5.3; BUSINESS §3, §6.3), so the repair is a further run that
    // `spend.admitFurtherRun` must admit (trivial, and within every cap counting what this action already spent), under the
    // Account's write lock, in the transaction that enqueues it. Otherwise there is no repair: the draft is REJECTED as it stands.
    let unrepaired: string | null = null;
    if (job.run === 1 && checked.verdict.pass === false) {
      const stale = operation.base(inputs, await store.read(scope, (rtx) => operation.current(rtx, scope, generation.projectId, inputs))).pass !== true;
      if (!stale && offering) {
        const repair = repairRequest(stored, offering.profile, text, checked.verdict, generation.fitReport as FitReport);
        // The canonical estimate of the request the repair would send (the same rule, prices and stale-price widening as admission).
        const repairEstimate = estimate({ request: repair.request, digest: requestDigest(repair.request), rule: rule as never, entries: prices, today: iso().slice(0, 10), policy: options.pricePolicy });
        const repairUpper = upperBound(repairEstimate);
        const repairJob = jobs.newJob({ jobId: ids.ordered() as JobId, generationId, projectId: generation.projectId, run: 2, provider: job.provider ?? effective.offeringId, ...(repairUpper === null ? {} : { admittedMicros: repairUpper }) });
        const why = `repair:${checked.verdict.guard}:${checked.verdict.reason}`;
        const counted1 = countedNow("yes", text, reported);
        unrepaired = await store.write(scope, async (wtx) => {
          // This Generation counts run 1 as settled and nothing else yet; the action has spent run 1's count. Committed spend
          // puts a Generation in the period it was created in, so the repair is tested against that period, not today's: a run 1
          // that ends after the Account's midnight must not move the repair into a period that will never count it.
          const created = Date.parse(generation.createdAt);
          const facts = (await wtx.spendFacts(admissionLookback(created))).map((f) => (f.generationId === generationId ? { ...f, countedMicros: counted1, pendingMicros: 0 } : f));
          const admission = admitFurtherRun({ estimate: repairEstimate, facts, now: created, caps: options.caps(scope), timeZone: (await wtx.settings()).timeZone ?? null, actionMicros: counted1 });
          if (admission.result === "refused") return admission.reason === "creator-cap" ? `creator-cap:${admission.cap}` : admission.reason;
          await call(wtx, operationRef, text, checked.verdict, reported);
          await jobs.settle(wtx, lease, "submitting", "succeeded", { operationRef, failureClass: null, billed: "yes", reason: why }, async () => {
            await wtx.insertRun({ generationId, jobId: lease.jobId, projectId: generation.projectId, run: 1, state: "succeeded", operationRef, failureClass: null, billed: "yes", reason: why, countedMicros: counted1, createdAt: iso() });
          });
          await jobs.enqueue(wtx, repairJob);
          return null;
        });
        if (unrepaired === null) {
          const [repairLease] = await jobs.claim(1, repairJob.jobId);
          return repairLease ? dispatch(scope, repairLease, operation) : { result: "in-progress", generationId };
        }
      }
    }

    await store.write(scope, async (wtx) => {
      const cost = await spent(wtx, generation, job.run, { request: outgoing.request, response: text, reported }, prices, "yes");
      const settleSucceeded = (outputs: readonly { kind: "option"; objectId: ObjectId; sequence: number }[], reason: string | null) =>
        jobs.settle(wtx, lease, "submitting", "succeeded", { operationRef, failureClass: null, billed: "yes", reason }, async () => {
          await wtx.insertRun({ generationId, jobId: lease.jobId, projectId: generation.projectId, run: job.run, state: "succeeded", operationRef, failureClass: null, billed: "yes", reason, countedMicros: countedNow("yes", text, reported), createdAt: iso() });
          await wtx.insertSettlement({ generationId, projectId: generation.projectId, outcome: "succeeded", reason, actual: cost, outputs, settledAt: iso() });
          await wtx.appendEvent({ type: "generation.settled", generationId, outcome: "succeeded", occurredAt: iso() });
        });
      // REJECTED: the raw output of every call stays on the call log; no Option exists (AI-map §5).
      const rejected = async (v: Verdict) => {
        await call(wtx, operationRef, text, v, reported);
        const reason = v.pass === true ? "rejected" : `rejected:${v.guard}:${v.reason}`;
        // A repair that was not admitted says so on the run history; the Generation's reason is the refusal.
        await settleFailed(wtx, lease, generation, job, "submitting", { failureClass: "unknown", billed: "yes", reason: unrepaired === null ? reason : `${reason};repair-not-admitted:${unrepaired}`, operationRef }, cost, countedNow("yes", text, reported), reason);
      };
      // A G1 to G3 refusal is REJECTED whatever the base did: there is no "use anyway" for altered dialogue (AI-map §5), so
      // such output is never an Option. Its raw text stays on the call log.
      const proposal = checked.proposal;
      if (proposal === null) return rejected(checked.verdict);
      // G4 reads the base in this transaction. A changed base is HELD: the clean paid output is stored as an Option, never applied.
      const base = operation.base(inputs, await operation.current(wtx, scope, generation.projectId, inputs));
      const held = base.pass !== true;
      const plan = operation.attach(proposal, generationId, () => ids.ordered());
      const provenance = g7Provenance(plan.body, generationId);
      if (!provenance.pass) return rejected(provenance);
      await call(wtx, operationRef, text, held ? base : passed(checked.verdict, base, provenance), reported);
      const objectId = ids.ordered() as ObjectId;
      const initiation = generation.initiation as { actionGroup: string };
      const committed = await history.commit(wtx, scope, { kind: plan.kind, projectId: generation.projectId, objectId, base: 0, body: plan.body },
        { actor: "generation", cause: "ai_generation", actionGroup: initiation.actionGroup as never, generationId, at: clock.now(), ids });
      if (committed.result !== "Applied") throw new Error(`attach refused: ${committed.result === "Refused" ? committed.reason : committed.result}`);
      await settleSucceeded([{ kind: "option", objectId, sequence: committed.revision.sequence }], held ? `held:${base.guard}:${base.reason}` : null);
    });
    return { result: "settled", generationId };
  }
  return dispatch;
}
export type Dispatch = ReturnType<typeof createDispatch>;
