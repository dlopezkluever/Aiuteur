import { describe, expect, it } from "vitest";
import { DISPATCH_GATE_CLAUSES, ENVIRONMENTS, type DispatchGateClause } from "@aiuteur/contract";
import { gate, type CredentialHandle, type GateInput } from "@aiuteur/providers";

// F3 (PROVIDERS §9): the ordered, closed clause list; the first failing clause is the answer.
const passing: GateInput = {
  operationClass: "text.create", status: "active", snapshot: { recorded: "s", catalogue: "s", transport: "s" },
  credential: Object.freeze({}) as CredentialHandle, fit: { blocked: null } as GateInput["fit"], digest: { expected: null, recorded: "d" },
  estimate: { form: "range" } as GateInput["estimate"], estimateConfirmed: false, environment: "local", transportKind: "fake", route: "ordinary",
};
/** One way to fail each clause, alone. */
const failing: { readonly [C in DispatchGateClause]: Partial<GateInput> } = {
  status: { status: "retired" },
  snapshot: { snapshot: { recorded: "s", catalogue: "t", transport: "s" } },
  credential: { credential: null },
  fit: { fit: { blocked: { reason: "over-limit" } } as unknown as GateInput["fit"] },
  "inspector-digest": { digest: { expected: "other", recorded: "d" } },
  estimate: { estimate: { form: "unknown" } as GateInput["estimate"] },
  environment: { environment: "production" },
  authorised: { operationClass: "audio.speech" },
};

describe("F3 dispatch gate", () => {
  it("passes a dispatchable request, and each clause refuses on its own failure", () => {
    expect(gate(passing)).toEqual({ result: "pass" });
    for (const clause of DISPATCH_GATE_CLAUSES) expect(gate({ ...passing, ...failing[clause] }), clause).toMatchObject({ result: "refused", clause });
  });

  it("the earliest failing clause in the contract's order is the answer", () => {
    const order = [...DISPATCH_GATE_CLAUSES];
    expect(order).toEqual(["status", "snapshot", "credential", "fit", "inspector-digest", "estimate", "environment", "authorised"]);
    for (const [i, earlier] of order.entries()) for (const later of order.slice(i + 1)) {
      expect(gate({ ...passing, ...failing[later], ...failing[earlier] }), `${earlier} before ${later}`).toMatchObject({ clause: earlier });
    }
  });

  it("authorised() holds its reserved last position: it refuses only voice work, which nothing can authorise yet", () => {
    for (const operationClass of ["text.create", "image.frame", "video.take", "audio.lipsync"] as const) expect(gate({ ...passing, operationClass })).toEqual({ result: "pass" });
    expect(gate({ ...passing, operationClass: "audio.voice" })).toMatchObject({ clause: "authorised", failureClass: "platform-configuration" });
  });

  it("environment() is the Record 7 DL7.2 matrix with DL7.4 routing: real only where a key is allowed, and in dev-live and staging only for a capped Account", () => {
    // Expected values written out from DL7.2 and DL7.4, not derived from the implementation's table.
    const expected: Record<string, boolean> = {
      "local fake ordinary": true, "local fake capped": true, "local real ordinary": false, "local real capped": false,
      "ci fake ordinary": true, "ci fake capped": true, "ci real ordinary": false, "ci real capped": false,
      "dev-live fake ordinary": true, "dev-live fake capped": true, "dev-live real ordinary": false, "dev-live real capped": true,
      "staging fake ordinary": true, "staging fake capped": true, "staging real ordinary": false, "staging real capped": true,
      "production fake ordinary": false, "production fake capped": false, "production real ordinary": true, "production real capped": true,
    };
    expect(ENVIRONMENTS).toEqual(["local", "ci", "dev-live", "staging", "production"]);
    for (const environment of ENVIRONMENTS) for (const transportKind of ["fake", "real"] as const) for (const route of ["ordinary", "capped"] as const) {
      const key = `${environment} ${transportKind} ${route}`;
      const result = gate({ ...passing, environment, transportKind, route });
      expect(result.result === "pass", key).toBe(expected[key]);
      if (result.result === "refused") expect(result, key).toMatchObject({ clause: "environment", failureClass: "platform-configuration" });
    }
    expect(gate({ ...passing, environment: "dev-live", transportKind: "real", route: "ordinary" })).toMatchObject({ reason: "real-offering-for-ordinary-account" });
    expect(gate({ ...passing, environment: "ci", transportKind: "real", route: "capped" })).toMatchObject({ reason: "real-offering-in-ci" });
  });
});
