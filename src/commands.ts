// Slash commands — the telegram-runtime command model ported to the console (docs
// 10: "session control goes on a separate channel from messages"):
//
//   • CONTROL (bare slash): /new /compact /stop(→interrupt) /wake /refresh
//     /interrupt /start — delivered to the DAEMON via the Fleet API command
//     endpoint (POST /fleet/v1/peers/<p>/<verb>), never as chat text. /stop maps to
//     `interrupt` — telegram parity: the owner means "interrupt the current turn",
//     not the daemon's stop-flag.
//   • /activity on|off|status — a CONSOLE-level per-peer toggle (the core has no such
//     command; it is a bridge feature in telegram too). Persisted in the console
//     settings file so it survives restarts; the activity engine (веха 2) reads it.
//   • /alias_* — the peer's OWN expansion aliases from its peer-profile.json
//     (`expansion.aliases`, re-read per message like telegram does): the console
//     expands the template server-side and delivers the result as a NORMAL message.
//   • Any other /token is NOT intercepted — it goes to the peer verbatim (agents have
//     their own slash surfaces, e.g. harness skills; the console must not eat them).

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { IAPEER_DIR, NAME_RE, PEER_PROFILE_FILE, RUNTIME } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'
import { writeJsonAtomic } from './fsAtomic.ts'

/** Console verb → Fleet API command. Keys are what the owner types. */
export const CONTROL_COMMANDS: Record<string, { fleet: string; hint: string }> = {
  new: { fleet: 'new', hint: 'fresh session (context reset)' },
  compact: { fleet: 'compact', hint: 'compact the session context' },
  stop: { fleet: 'interrupt', hint: 'interrupt the current turn' },
  interrupt: { fleet: 'interrupt', hint: 'interrupt the current turn' },
  wake: { fleet: 'wake', hint: 'wake the peer session' },
  refresh: { fleet: 'refresh', hint: 'refresh the session (fresh-next)' },
  start: { fleet: 'start', hint: 'clear the stop flag' },
}

/** Commands surfaced in the composer menu (the full CONTROL_COMMANDS set stays
 *  accepted; the menu shows the telegram-parity core + wake). */
export const MENU_COMMANDS = ['new', 'compact', 'stop', 'wake', 'activity'] as const

export type SlashCommand =
  | { kind: 'control'; verb: string; fleet: string }
  | { kind: 'activity'; arg: 'on' | 'off' | 'status' }
  | { kind: 'alias'; key: string; rest: string }

/** Parse a composer message as a slash command. Returns null when the text is not a
 *  recognized command — the caller MUST then deliver it verbatim. */
export function parseSlashCommand(text: string, aliasKeys: readonly string[] = []): SlashCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const [head = '', ...restParts] = trimmed.split(/\s+/)
  const rest = restParts.join(' ')
  const token = head.slice(1).toLowerCase()
  if (token === 'activity') {
    const arg = rest.trim().toLowerCase()
    if (arg === 'on' || arg === 'off') return { kind: 'activity', arg }
    if (arg === '' || arg === 'status') return { kind: 'activity', arg: 'status' }
    return null // `/activity blah` — not a command form we know; deliver verbatim
  }
  if (!rest && CONTROL_COMMANDS[token]) {
    return { kind: 'control', verb: token, fleet: CONTROL_COMMANDS[token].fleet }
  }
  if (aliasKeys.includes(head)) {
    // Only the delimiter belongs to the command. Everything after it
    // belongs to the draft, including indentation and the final LF.
    return { kind: 'alias', key: head, rest: text.trimStart().slice(head.length+1) }
  }
  return null
}

/** Expand an alias template. The alias body replaces the command token; any trailing
 *  text the owner typed after the alias is appended on its own paragraph. */
export function expandAlias(template: string, rest: string): string {
  return rest ? `${template}\n\n${rest}` : template
}

// ── peer alias resolution (registry → peer cwd → local profile) ───────────────

interface RegistryPeer {
  personality?: string
  cwd?: string
}

function readRegistryPeers(env: NodeJS.ProcessEnv): RegistryPeer[] {
  const path = join(resolveIapeerRoot(env), 'peers-profiles.json')
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { peers?: unknown }
    return Array.isArray(raw.peers) ? (raw.peers as RegistryPeer[]) : []
  } catch {
    return []
  }
}

/** All registry personalities (for the activity panel scan). */
export function listRegistryPeers(env: NodeJS.ProcessEnv = process.env): string[] {
  return readRegistryPeers(env)
    .map(p => (typeof p.personality === 'string' ? p.personality : ''))
    .filter(p => NAME_RE.test(p))
}

export function findPeerCwd(personality: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!NAME_RE.test(personality)) return null
  const entry = readRegistryPeers(env).find(p => p.personality === personality)
  return entry && typeof entry.cwd === 'string' && entry.cwd ? entry.cwd : null
}

/** The peer's expansion aliases, re-read per call (telegram parity: aliases are live
 *  config, not boot-time state). Returns {} when the peer/profile/section is absent. */
export function readPeerAliases(
  personality: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const cwd = findPeerCwd(personality, env)
  if (!cwd) return {}
  const path = join(cwd, IAPEER_DIR, PEER_PROFILE_FILE)
  if (!existsSync(path)) return {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      expansion?: { aliases?: Record<string, unknown> }
    }
    const aliases = raw.expansion?.aliases
    if (!aliases || typeof aliases !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(aliases)) {
      if (typeof value === 'string' && /^\/[a-z0-9_]{1,32}$/i.test(key)) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

// ── console settings (per-peer activity toggle) ────────────────────────────────

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'runtimes', RUNTIME, 'settings.json')
}

interface ConsoleSettings {
  /** Per-peer activity-stream toggle; ABSENT means ON (the product default). */
  activity?: Record<string, boolean>
}

function readSettings(env: NodeJS.ProcessEnv): ConsoleSettings {
  const path = settingsPath(env)
  if (!existsSync(path)) return {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    return raw && typeof raw === 'object' ? (raw as ConsoleSettings) : {}
  } catch {
    return {}
  }
}

export function activityEnabled(peer: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const settings = readSettings(env)
  return settings.activity?.[peer] !== false
}

export function setActivityEnabled(peer: string, on: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const settings = readSettings(env)
  const activity = { ...(settings.activity ?? {}) }
  if (on) delete activity[peer]
  else activity[peer] = false
  writeJsonAtomic(settingsPath(env), { ...settings, activity })
}
