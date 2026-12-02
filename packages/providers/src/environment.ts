import type { Environment } from "@aiuteur/contract";
import type { Catalogue } from "./catalogue.ts";
import type { TransportKind } from "./transport.ts";

// F2, the environment rule (PROVIDERS-AND-MODELS F2; VERIFICATION §3.2 lines 4 and 5; Record 7 DL7.2, DL7.4). One table
// decides, for every environment, whether a real provider key may be wired and whether a fake may be: the boot guard, the
// per-Account Catalogue and the F3 `environment` clause all read it, so they cannot disagree.

/**
 * Which Accounts may reach a real transport. `capped` is a smoke or eval Account, bounded by its caps through the ordinary
 * `spend.admit` (VERIFICATION §7.2 Cost bounds); every other Account is `ordinary`.
 */
export type AccountRoute = "capped" | "ordinary";

export interface EnvironmentRule {
  /** A real provider key (so a real adapter) may be wired at all. */
  readonly realKeys: boolean;
  /** A fake Offering, `Mailer` or `BlobStore` may be wired. */
  readonly fakes: boolean;
  /** Whether an ordinary Account's work reaches a real transport, or is served by fakes (DL7.4). */
  readonly realForOrdinary: boolean;
}

/** The DL7.2 matrix. Staging and dev-live dispatch real Offerings only for the capped Accounts (VERIFICATION §3.2; DL7.4). */
export const ENVIRONMENT_RULES: { readonly [E in Environment]: EnvironmentRule } = Object.freeze({
  local: { realKeys: false, fakes: true, realForOrdinary: false },
  ci: { realKeys: false, fakes: true, realForOrdinary: false },
  "dev-live": { realKeys: true, fakes: true, realForOrdinary: false },
  staging: { realKeys: true, fakes: true, realForOrdinary: false },
  production: { realKeys: true, fakes: false, realForOrdinary: true },
});

/** A composition root wired something its environment refuses (F2). The process must not start. */
export class EnvironmentRefused extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`environment refused: ${issues.join("; ")}`);
    this.issues = issues;
  }
}

/** Whether work of this Account may be sent on a transport of this kind in this environment. */
export function dispatchable(environment: Environment, kind: TransportKind, route: AccountRoute): boolean {
  const rule = ENVIRONMENT_RULES[environment];
  if (kind === "fake") return rule.fakes;
  return rule.realKeys && (route === "capped" || rule.realForOrdinary);
}

/**
 * The F2 boot guard over what a composition root wires: a real provider key (one per real adapter) is refused in `local` and
 * `ci`; a fake Offering is refused in `production`. Throws EnvironmentRefused naming every refused item.
 */
export function bootTransports(environment: Environment, transports: readonly { readonly kind: TransportKind; readonly profile: { readonly offeringId: string } }[]): void {
  const rule = ENVIRONMENT_RULES[environment];
  const issues = transports.flatMap((t) =>
    t.kind === "real" && !rule.realKeys ? [`real provider key for ${t.profile.offeringId} in ${environment}`]
      : t.kind === "fake" && !rule.fakes ? [`fake Offering ${t.profile.offeringId} in ${environment}`] : []);
  if (issues.length > 0) throw new EnvironmentRefused(issues);
}

/**
 * The Catalogue as one Account sees it (DL7.4): only Offerings whose kind it may be sent on. In `dev-live` and `staging` an
 * ordinary Account selects among the fakes, so ordinary use never spends; a capped smoke or eval Account selects among the
 * real Offerings only, since exercising them is what it exists for. Selection, preview and creation read this, and the F3
 * gate checks the matrix again immediately before `submit`.
 */
export function catalogueFor(catalogue: Catalogue, environment: Environment, route: AccountRoute): Catalogue {
  const rule = ENVIRONMENT_RULES[environment];
  const realOnly = route === "capped" && rule.realKeys && !rule.realForOrdinary;
  const offerings = catalogue.offerings.filter((o) => dispatchable(environment, o.profile.kind, route) && (!realOnly || o.profile.kind === "real"));
  return offerings.length === catalogue.offerings.length ? catalogue : Object.freeze({ ...catalogue, offerings: Object.freeze(offerings) }) as Catalogue;
}
