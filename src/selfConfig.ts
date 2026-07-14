// Per-peer self-config hook — the shared contract BOTH provision modes call (layer 2
// of the presence-runtime contract, § «Per-peer self-config-хук»). The foundation
// invokes it per peer as `web-runtime self-config` with cwd = the peer's cwd and the
// peer context in NAMESPACED env (IAPEER_PEER_PERSONALITY/_CWD/_RUNTIME/_INTELLIGENCE
// + IAPEER_ROOT — NOT the bare PEER_* the identity gate keys on). Our job is the
// web-specific state: this owner's console BINDING (interfaces.web = { port? }).
//
// NARROW schema: interfaces.web = { port? } — the loopback port the console listens
// on. Nothing else: auth lives at the operator's edge (tunnel + access gate), the
// daemon address is discovered via router.json, history is in-memory. NO sender-guard
// (like voicetalk, unlike telegram's bot_username): the console is a single local
// endpoint of the owner — any fleet peer may answer into it, there is no separate
// "web-face" sender to record.
//
// IDEMPOTENT ("ensure runtime state for peer X"): read-merge-write, byte-stable.
// exit 0 = configured, ≠0 = failed (the foundation is fail-closed — a failed hook
// means the plist is written but NOT bootstrapped, so a misconfigured always-on web
// session never crash-loops).
//
// IDENTITY IS THE FOUNDATION'S DOMAIN — and web is intelligence-GATED (the launch
// primitive requires natural; the foundation provisions it). So the hook does a RAW
// read-merge-write that PRESERVES every field the foundation provisioned (especially
// `intelligence`=natural and `personality`). It deliberately does NOT use a typed
// reader that would coerce contract values and clobber them (the pilot-notifier
// lesson: preserve, don't re-derive identity).
//
// OPERATOR INPUTS come via env at `iapeer create` time (the foundation forwards the
// whole env into the hook): WEB_RUNTIME_PORT → interfaces.web.port. Absent input →
// the hook is still `configured` (a no-op that confirms state); the runtime then
// listens on the default port (constants.DEFAULT_PORT).

import { existsSync, readFileSync } from 'fs'
import { basename, join } from 'path'
import { IAPEER_DIR, NAME_RE, PEER_PROFILE_FILE } from './constants.ts'
import { writeJsonAtomic } from './fsAtomic.ts'

export interface SelfConfigOptions {
  env?: NodeJS.ProcessEnv
  cwd?: string
}

export interface SelfConfigOutcome {
  personality: string
  profilePath: string
  /** What was written into interfaces.web this run (for the CLI summary/log). */
  port?: number
}

function trimmed(value: string | undefined): string | undefined {
  const v = value?.trim()
  return v && v.length > 0 ? v : undefined
}

/** Parse + validate an operator-supplied port. Invalid input FAILS the hook loudly
 *  (fail-closed: a typo'd port must surface at create, not at first launch). */
export function parsePort(raw: string): number {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`WEB_RUNTIME_PORT must be an integer in [1024, 65535], got "${raw}"`)
  }
  return port
}

/** Resolve the peer's personality for this hook invocation: prefer the NAMESPACED
 *  IAPEER_PEER_PERSONALITY (the contract env), then the bare PEER_PERSONALITY, then
 *  the cwd basename (so a manual `web-runtime self-config` in a peer cwd works). */
function resolvePersonality(env: NodeJS.ProcessEnv, cwd: string): string {
  const candidate =
    trimmed(env.IAPEER_PEER_PERSONALITY) ?? trimmed(env.PEER_PERSONALITY) ?? basename(cwd).toLowerCase()
  if (!NAME_RE.test(candidate)) {
    throw new Error(`self-config: resolved personality "${candidate}" must match /^[a-z][a-z0-9-]{0,31}$/`)
  }
  return candidate
}

function peerProfilePath(cwd: string): string {
  return join(cwd, IAPEER_DIR, PEER_PROFILE_FILE)
}

/** Read the peer profile as a RAW object (no typed coercion) so every foundation-
 *  provisioned field — especially `intelligence` — round-trips untouched. Returns {}
 *  when the file is absent or malformed (nothing to preserve in the malformed case). */
function readRawProfile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  } catch {
    // malformed → start clean (nothing valid to preserve)
  }
  return {}
}

/**
 * Configure runtime state for ONE web peer (idempotent). Merges this owner's console
 * binding (port, from env) into <cwd>/.iapeer/peer-profile.json `interfaces.web`,
 * PRESERVING every other field — most importantly the foundation-provisioned
 * `intelligence` (natural). Atomic tmp+rename. Returns what was configured.
 */
export function runSelfConfig(opts: SelfConfigOptions = {}): SelfConfigOutcome {
  const env = opts.env ?? process.env
  const cwd = opts.cwd ?? trimmed(env.IAPEER_PEER_CWD) ?? process.cwd()
  const personality = resolvePersonality(env, cwd)
  const profilePath = peerProfilePath(cwd)

  const profile = readRawProfile(profilePath)

  // Operator-supplied console binding (env, forwarded by the foundation).
  const portRaw = trimmed(env.WEB_RUNTIME_PORT)
  const port = portRaw === undefined ? undefined : parsePort(portRaw)

  // Merge interfaces.web (preserve any existing web fields). Only set port when
  // provided — never blank out a value the operator set earlier.
  const interfaces =
    profile.interfaces && typeof profile.interfaces === 'object' && !Array.isArray(profile.interfaces)
      ? { ...(profile.interfaces as Record<string, unknown>) }
      : {}
  const web =
    (interfaces as { web?: unknown }).web && typeof (interfaces as { web?: unknown }).web === 'object'
      ? { ...((interfaces as { web: Record<string, unknown> }).web) }
      : {}
  if (port !== undefined) web.port = port
  ;(interfaces as Record<string, unknown>).web = web

  // Identity stays the foundation's domain — spread the raw profile FIRST so every
  // provisioned field (intelligence=natural, personality, runtimes, description, and
  // any unknown adjacent-contract fields) is preserved; only `interfaces` is replaced.
  const merged: Record<string, unknown> = { ...profile, interfaces }

  writeJsonAtomic(profilePath, merged)

  return { personality, profilePath, ...(port !== undefined ? { port } : {}) }
}
