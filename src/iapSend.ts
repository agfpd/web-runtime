// Inbound delivery — the send_to_peer wrapper (owner's browser → fleet, via the daemon
// CLI). Mirrors the voicetalk/telegram siblings: shell out `iapeer send <target>
// --message-file <tmp>` FROM the owner's identity (PEER_RUNTIME=web), so the daemon
// stamps the envelope with from-runtime=web (the modality cue) and
// from-personality=<owner>. Bounded by a timeout; never throws — resolves a tagged
// result the HTTP layer turns into an honest verdict for the browser.

import { rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { spawn } from 'child_process'
import { BIN_NAME, RUNTIME } from './constants.ts'

// Kept shorter than the daemon wake-deadline so the channel never wedges behind a
// stuck CLI child. The browser POST waits synchronously on this verdict.
const IAP_SEND_TIMEOUT_MS = Number(process.env.WEB_RUNTIME_IAP_SEND_TIMEOUT_MS ?? '') || 60_000

// Modality frame appended to every console-originated message so a naive agent routes
// its reply back INTO the console: replies without runtime="web" anchor on the
// recipient's default_runtime (usually telegram) and never reach the browser. Cheap to
// remove: one env (WEB_RUNTIME_FRAME=0), one const, one call site. The daemon ALSO
// stamps from-runtime=web on the envelope; the text frame is the belt-and-suspenders
// that survives an agent ignoring the runtime attribute.
const FRAME_ENABLED = process.env.WEB_RUNTIME_FRAME !== '0'

export function frameConsoleInbound(text: string, owner: string): string {
  if (!FRAME_ENABLED) return text
  return `${text}\n\n[web console — the owner writes from the browser fleet console; a reply reaches it only via send_to_peer("${owner}", runtime="web")]`
}

/** Namespaced env identifying the OWNER as the sender. The three must be coherent —
 *  the daemon enforces PEER_IDENTITY === PEER_RUNTIME-PEER_PERSONALITY. */
export function iapEnv(ownerPersonality: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PEER_PERSONALITY: ownerPersonality,
    PEER_RUNTIME: RUNTIME,
    PEER_IDENTITY: `${RUNTIME}-${ownerPersonality}`,
  }
}

export type IapSendResult =
  | { ok: true; stdout: string; stderr: string; deliveredRuntime?: string }
  | { ok: false; detail: string; stdout: string; stderr: string; notStarted?: boolean; timedOut?: boolean; timeoutMs?: number }

function cleanIapSendDetail(detail: string): string {
  return detail
    .replace(/^\s*iapeer\s+send:\s*/i, '')
    .replace(/^\s*iap\s+send\s+failed:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseLogfmtValue(line: string, key: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${key}=(?:"((?:\\\\.|[^"\\\\])*)"|(\\S+))`)
  const m = re.exec(line)
  if (!m) return undefined
  if (m[1] !== undefined) return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  return m[2]
}

/** Accept both the CLI shape (non-zero + stderr "iapeer send: <err>") and the
 *  lower-level result vocabulary (ok=false err=…, or a JSON line with ok:false) so the
 *  bridge keys on the contract word, not one concrete presentation. */
function parseIapSendNotOk(stdout: string, stderr: string): string | null {
  const combined = `${stdout}\n${stderr}`
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>
        if (obj.ok === false) {
          const detail = obj.err ?? obj.error ?? obj.reason ?? obj.detail
          return cleanIapSendDetail(typeof detail === 'string' && detail ? detail : 'delivery failed')
        }
      } catch {}
    }
    if (/\bok=false\b/.test(line)) {
      const detail =
        parseLogfmtValue(line, 'err') ??
        parseLogfmtValue(line, 'error') ??
        parseLogfmtValue(line, 'reason') ??
        parseLogfmtValue(line, 'detail')
      return cleanIapSendDetail(detail ?? 'delivery failed')
    }
  }
  return null
}

function formatTimeoutSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000))
}

export function iapDeliveryFailureVerdict(result: Extract<IapSendResult, { ok: false }>): string {
  if (result.timedOut) {
    return `not delivered: delivery timed out after ${formatTimeoutSeconds(result.timeoutMs ?? IAP_SEND_TIMEOUT_MS)}s — check the session`
  }
  return `not delivered: ${cleanIapSendDetail(result.detail) || 'delivery failed'}`
}

/** `iapeer send` verdict line: «delivered to <p> (<runtime>)» or «queued for <p>
 *  (<runtime>), depth …». The runtime is the core's `delivery.delivered_to.runtime` —
 *  authoritative for which endpoint's activity to watch (docs/20-opencode). */
export function parseDeliveredRuntime(stdout: string): string | undefined {
  const m = /^(?:delivered to|queued for) [a-z][a-z0-9-]* \(([a-z][a-z0-9]*)\)/m.exec(stdout)
  return m?.[1]
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Shell out the daemon's `iapeer send <target> --message-file <tmp>` from the owner's
 *  identity. Exported so a unit test drives it against a faked iap bin. */
export async function runIapSendCommand(args: {
  bin: string
  cwd: string
  env: NodeJS.ProcessEnv
  targetPersonality: string
  message: string
  topic?: string
  attachments?: string[]
  timeoutMs?: number
}): Promise<IapSendResult> {
  const timeoutMs = args.timeoutMs ?? IAP_SEND_TIMEOUT_MS
  const tmp = join(tmpdir(), `${BIN_NAME}-${process.pid}-${Date.now()}-${randomUUID()}.txt`)
  writeFileSync(tmp, args.message || '(message)', { mode: 0o600 })
  try {
    const argv = ['send', args.targetPersonality, '--message-file', tmp]
    if (args.topic) argv.push('--topic', args.topic)
    for (const attachment of args.attachments ?? []) argv.push('--attachment', attachment)
    return await new Promise<IapSendResult>(resolve => {
      let stdout = ''
      let stderr = ''
      let settled = false
      let child: ReturnType<typeof spawn> | undefined
      const finish = (result: IapSendResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => {
        try {
          child?.kill('SIGKILL')
        } catch {}
        finish({
          ok: false,
          detail: `delivery timed out after ${formatTimeoutSeconds(timeoutMs)}s`,
          stdout,
          stderr,
          timedOut: true,
          timeoutMs,
        })
      }, timeoutMs)
      try {
        child = spawn(args.bin, argv, { cwd: args.cwd, env: args.env, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (err) {
        finish({ ok: false, notStarted: true, detail: formatError(err), stdout, stderr })
        return
      }
      child.stdout?.on('data', data => (stdout += String(data)))
      child.stderr?.on('data', data => (stderr += String(data)))
      child.on('error', err => finish({ ok: false, notStarted: child?.pid == null, detail: err.message, stdout, stderr }))
      child.on('close', status => {
        const notOk = parseIapSendNotOk(stdout, stderr)
        if (notOk) {
          finish({ ok: false, detail: notOk, stdout, stderr })
          return
        }
        if (status === 0) {
          const deliveredRuntime = parseDeliveredRuntime(stdout)
          finish({ ok: true, stdout, stderr, ...(deliveredRuntime ? { deliveredRuntime } : {}) })
          return
        }
        finish({
          ok: false,
          detail: cleanIapSendDetail((stderr || stdout || `exit ${status}`).trim()),
          stdout,
          stderr,
        })
      })
    })
  } finally {
    rmSync(tmp, { force: true })
  }
}
