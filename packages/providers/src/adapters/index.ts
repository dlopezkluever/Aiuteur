// The adapter face's real adapters (PROVIDERS-AND-MODELS §7.2), keyed by the `adapterId` a profile names, so a composition
// root wires an adapter from Catalogue data without naming a vendor (R9).
import type { ProfileSnapshot } from "../profile.ts";
import type { CredentialHandle, RealAdapter } from "../transport.ts";
import { LiveTextTransport, liveTextCredential } from "./google-text.ts";

export type AdapterFetch = ConstructorParameters<typeof LiveTextTransport>[0]["fetch"];

const ADAPTERS: Readonly<Record<string, { create(profile: ProfileSnapshot, fetch: AdapterFetch): RealAdapter; credential(key: string): CredentialHandle }>> = Object.freeze({
  "live-text-http": { create: (profile, fetch) => new LiveTextTransport({ profile, fetch }), credential: liveTextCredential },
});

/** The real adapter for a profile and the credential minting for its key. Throws for an adapter id nothing implements. */
export function realAdapter(profile: ProfileSnapshot, fetch: AdapterFetch): { readonly transport: RealAdapter; credential(key: string): CredentialHandle } {
  const entry = ADAPTERS[profile.adapterId];
  if (entry === undefined) throw new Error(`no real adapter ${profile.adapterId}`);
  return { transport: entry.create(profile, fetch), credential: entry.credential };
}
