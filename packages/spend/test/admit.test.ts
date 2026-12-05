import { describe, expect, it } from "vitest";
import { priceEntries } from "@aiuteur/providers";
import { admit, admitFurtherRun, derivedQuantities, TRIVIAL_SPEND_MICROS, runCounted, settleActual, upperBoundMicros, type Caps, type SpendFact } from "@aiuteur/spend";
import { FAKE_TEXT_PROFILE, syntheticCatalogue } from "@aiuteur/testing";

// spend.admit over explicit values (BUSINESS §6.3). No production default exists; every figure here is a test value.
const point = (amountMicros: number) => ({ form: "point" as const, currency: "USD" as const, amountMicros, basis: { requestDigest: "sha256:x", quantities: [], entries: [] } });
const caps = (creator: Partial<Caps["creator"]>): Caps => ({ creator: { dailyMicros: null, monthlyMicros: null, perActionMicros: null, ...creator }, ceiling: { dailyMicros: null, monthlyMicros: null } });
const computed = (createdAt: string, amountMicros: number, maybeRuns = 0): SpendFact => ({ createdAt, estimate: point(100), actual: { form: "computed", currency: "USD", amountMicros, quantities: [] }, countedMicros: amountMicros + maybeRuns * 100, pendingMicros: null });
const at = (iso: string) => Date.parse(iso);

describe("actual cost: reported, computed, unknown (BUSINESS §4.4)", () => {
  const catalogue = syntheticCatalogue();
  const entries = priceEntries(catalogue, "fake-text", "text.create");
  const rule = FAKE_TEXT_PROFILE.cost.billedQuantity;
  const request = { textParts: [{ layerKey: "source-material", text: "a".repeat(1000), layerDigest: "d" }], mediaParts: [], parameters: { maxOutputTokens: 2048 }, rewrites: [] };
  it("derives a run's quantities from its own request and answer, within the request's bounds", () => {
    expect(derivedQuantities(rule, request, "b".repeat(400))).toEqual([{ unit: "input-token", amount: 1000 }, { unit: "output-token", amount: 400 }]);
    expect(derivedQuantities(rule, request, "b".repeat(5000))).toEqual([{ unit: "input-token", amount: 1000 }, { unit: "output-token", amount: 2048 }]);
    expect(derivedQuantities(rule, request, null)).toBeNull(); // the output is only the provider's to say
  });
  it("prices each run by its own quantities and adds each run once; computed when any run was not reported", () => {
    const one = { reported: [{ unit: "input-token" as const, amount: 1000 }, { unit: "output-token" as const, amount: 1000 }], derived: null };
    const two = { reported: null, derived: [{ unit: "input-token" as const, amount: 2000 }, { unit: "output-token" as const, amount: 100 }] };
    expect(settleActual([one], entries, "yes")).toMatchObject({ form: "reported", amountMicros: 18_000 });
    expect(settleActual([one, two], entries, "yes")).toMatchObject({ form: "computed", amountMicros: 18_000 + 6_000 + 1_500 });
    expect(settleActual([two], entries, "yes")).toMatchObject({ form: "computed", amountMicros: 7_500 });
  });
  it("stays unknown when no run was billed yes or a billed run's quantity cannot be known", () => {
    expect(settleActual([], entries, "maybe")).toEqual({ form: "unknown", billed: "maybe" });
    expect(settleActual([], entries, "no")).toEqual({ form: "unknown", billed: "no" });
    expect(settleActual([{ reported: null, derived: null }], entries, "yes")).toEqual({ form: "unknown", billed: "yes" });
  });
});

describe("what each run counts (BUSINESS §5.3)", () => {
  const entries = priceEntries(syntheticCatalogue(), "fake-text", "text.create");
  const rule = FAKE_TEXT_PROFILE.cost.billedQuantity;
  const request = { textParts: [{ layerKey: "source-material", text: "a".repeat(1000), layerDigest: "d" }], mediaParts: [], parameters: { maxOutputTokens: 2048 }, rewrites: [] };
  const upper = upperBoundMicros({ request, digest: "d", rule, entries, today: "2026-10-28", policy: { widenAfterDays: 30, unknownAfterDays: 90, driftPermille: 100 } })!;
  it("a run's upper bound is its own request at the declared maximum", () => expect(upper).toBe(3_000 + 30_720));
  it("no counts nothing; maybe counts the run's upper bound; yes counts reported, else derived, else the upper bound", () => {
    const base = { reported: null, derived: null, upperMicros: upper };
    expect(runCounted({ ...base, billed: "no" }, entries)).toBe(0);
    expect(runCounted({ ...base, billed: "maybe" }, entries)).toBe(upper);
    expect(runCounted({ ...base, billed: "yes" }, entries)).toBe(upper);
    expect(runCounted({ ...base, billed: "yes", derived: [{ unit: "input-token", amount: 1000 }, { unit: "output-token", amount: 100 }] }, entries)).toBe(3_000 + 1_500);
    expect(runCounted({ ...base, billed: "yes", reported: [{ unit: "input-token", amount: 1000 }], derived: [{ unit: "input-token", amount: 9000 }] }, entries)).toBe(3_000);
  });
  it("a generation without per-run counts (written by the previous image) falls back to its actual, else its estimate", () => {
    const now = at("2026-06-10T13:00:00Z");
    const legacy = (actual: unknown): SpendFact => ({ createdAt: "2026-06-10T12:00:00Z", estimate: point(500), actual, countedMicros: null, pendingMicros: null });
    expect(admit({ estimate: point(100), facts: [legacy({ form: "unknown", billed: "yes" })], now, caps: caps({ dailyMicros: 599 }), timeZone: "UTC" })).toMatchObject({ result: "refused" });
    expect(admit({ estimate: point(100), facts: [legacy({ form: "unknown", billed: "yes" })], now, caps: caps({ dailyMicros: 600 }), timeZone: "UTC" })).toEqual({ result: "admitted" });
  });
});

describe("committed spend", () => {
  it("a settled COMPUTED actual counts toward the next admission, exactly as a reported one does", () => {
    const facts = [computed("2026-06-10T12:00:00Z", 900)];
    const now = at("2026-06-10T13:00:00Z");
    expect(admit({ estimate: point(100), facts, now, caps: caps({ dailyMicros: 1_000 }), timeZone: "UTC" })).toEqual({ result: "admitted" });
    expect(admit({ estimate: point(100), facts, now, caps: caps({ dailyMicros: 999 }), timeZone: "UTC" })).toEqual({ result: "refused", reason: "creator-cap", cap: "daily", remainingMicros: 99 });
  });
  it("a maybe-billed run adds its estimate until reconciled; a settled run known unbilled adds nothing", () => {
    const now = at("2026-06-10T13:00:00Z");
    const maybe = [computed("2026-06-10T12:00:00Z", 900, 1)];
    expect(admit({ estimate: point(100), facts: maybe, now, caps: caps({ dailyMicros: 1_099 }), timeZone: "UTC" })).toMatchObject({ result: "refused" });
    const unbilled: SpendFact[] = [{ createdAt: "2026-06-10T12:00:00Z", estimate: point(500), actual: { form: "unknown", billed: "no" }, countedMicros: 0, pendingMicros: null }];
    expect(admit({ estimate: point(100), facts: unbilled, now, caps: caps({ dailyMicros: 100 }), timeZone: "UTC" })).toEqual({ result: "admitted" });
  });
  it("an unsettled Generation whose repair is in flight counts run 1's count plus the repair's admitted bound, not its creating estimate", () => {
    const now = at("2026-06-10T13:00:00Z");
    // Estimate 500; run 1 settled counting 300; the repair was admitted at 700 and has not settled: 1,000 is committed.
    const inFlight: SpendFact[] = [{ createdAt: "2026-06-10T12:00:00Z", estimate: point(500), actual: null, countedMicros: 300, pendingMicros: 700 }];
    expect(admit({ estimate: point(100), facts: inFlight, now, caps: caps({ dailyMicros: 1_099 }), timeZone: "UTC" })).toMatchObject({ result: "refused", remainingMicros: 99 });
    expect(admit({ estimate: point(100), facts: inFlight, now, caps: caps({ dailyMicros: 1_100 }), timeZone: "UTC" })).toEqual({ result: "admitted" });
    // A later run with no admitted bound recorded counts the Generation's estimate in its place (no current path enqueues one).
    const unrecorded: SpendFact[] = [{ ...inFlight[0]!, pendingMicros: null }];
    expect(admit({ estimate: point(100), facts: unrecorded, now, caps: caps({ dailyMicros: 899 }), timeZone: "UTC" })).toMatchObject({ result: "refused", remainingMicros: 99 });
  });
});

describe("periods are the Account's local calendar day and month (BUSINESS §6.1, §9)", () => {
  it("America/Los_Angeles: UTC has crossed midnight and the month, the Account has not, so earlier spend still counts", () => {
    // 2026-11-01T03:00Z is Oct 31, 20:00 in Los Angeles; the fact (Oct 31, 13:00 there) is the same local day and month.
    const facts = [computed("2026-10-31T20:00:00Z", 900)];
    const now = at("2026-11-01T03:00:00Z");
    expect(admit({ estimate: point(100), facts, now, caps: caps({ dailyMicros: 999 }), timeZone: "America/Los_Angeles" })).toMatchObject({ result: "refused", cap: "daily" });
    expect(admit({ estimate: point(100), facts, now, caps: caps({ monthlyMicros: 999 }), timeZone: "America/Los_Angeles" })).toMatchObject({ result: "refused", cap: "monthly" });
    // The same instants for an Account configured as UTC: a new UTC day and month, so nothing counts.
    expect(admit({ estimate: point(100), facts, now, caps: caps({ dailyMicros: 999, monthlyMicros: 999 }), timeZone: "UTC" })).toEqual({ result: "admitted" });
  });
  it("Pacific/Kiritimati: the same UTC day is already the Account's next day, so the daily total starts again", () => {
    // Fact: Nov 1, 15:00 on Kiritimati (UTC+14). Now: Nov 2, 01:00 there. Same UTC day, different Account day, same month.
    const facts = [computed("2026-11-01T01:00:00Z", 900)];
    const now = at("2026-11-01T11:00:00Z");
    expect(admit({ estimate: point(100), facts, now, caps: caps({ dailyMicros: 999 }), timeZone: "Pacific/Kiritimati" })).toEqual({ result: "admitted" });
    expect(admit({ estimate: point(100), facts, now, caps: caps({ dailyMicros: 999 }), timeZone: "UTC" })).toMatchObject({ result: "refused" });
    expect(admit({ estimate: point(100), facts, now, caps: caps({ monthlyMicros: 999 }), timeZone: "Pacific/Kiritimati" })).toMatchObject({ result: "refused", cap: "monthly" });
  });
  it("an Account with a limit but no timezone cannot be admitted; with no limit it needs none", () => {
    expect(() => admit({ estimate: point(100), facts: [], now: 0, caps: caps({ dailyMicros: 1 }), timeZone: null })).toThrow(/time zone/);
    expect(admit({ estimate: point(100), facts: [], now: 0, caps: caps({}), timeZone: null })).toEqual({ result: "admitted" });
  });
});

describe("a further automatic run of an approved action (the repair: JOB-LIFECYCLE §5.3 item 2; BUSINESS §3)", () => {
  const now = at("2026-06-10T13:00:00Z");
  const further = (estimate: number, c: Caps, actionMicros = 0) => admitFurtherRun({ estimate: point(estimate), facts: [], now, caps: c, timeZone: "UTC", actionMicros });
  it("starts only below the trivial threshold ($0.05), whatever the caps", () => {
    expect(TRIVIAL_SPEND_MICROS).toBe(50_000);
    expect(further(49_999, caps({}))).toEqual({ result: "admitted" });
    expect(further(50_000, caps({}))).toEqual({ result: "refused", reason: "not-trivial" });
  });
  it("the per-action cap tests the whole action: what it already counts plus this run's bound, exact at the boundary", () => {
    // The action counted 2,619 in run 1; the repair's bound is 33,711: the action may reach 36,330.
    expect(further(33_711, caps({ perActionMicros: 36_330 }), 2_619)).toEqual({ result: "admitted" });
    expect(further(33_711, caps({ perActionMicros: 36_329 }), 2_619)).toMatchObject({ result: "refused", reason: "creator-cap", cap: "action" });
    // A cap the action has already used up refuses any further run, and never reports a negative remainder.
    expect(further(1, caps({ perActionMicros: 2_000 }), 2_619)).toEqual({ result: "refused", reason: "creator-cap", cap: "action", remainingMicros: 0 });
  });
  it("an unknown estimate is refused", () => {
    expect(admitFurtherRun({ estimate: { form: "unknown" as const, reason: "no-price-entry" as const, basis: point(0).basis }, facts: [], now, caps: caps({}), timeZone: "UTC", actionMicros: 0 })).toEqual({ result: "refused", reason: "price-unknown" });
  });
});
