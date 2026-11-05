// Types for the vendored core leaf (see scripts/vendor-peer-profile.ts).
/** Cooperative, fail-closed peer-profile patch: sync void callback mutates only
 *  owned fields inside <cwd>/.iapeer/.peer-profile.lock; throws without writing on
 *  malformed JSON, protocol mismatch or lock timeout. */
export declare function patchPeerProfile(cwd: string, mutate: (raw: Record<string, unknown>) => void): void
export declare const PEER_PROFILE_PATCH_PROTOCOL: number
