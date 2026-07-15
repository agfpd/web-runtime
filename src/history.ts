// Durable chat history — the JSONL append log that turns the MVP's in-memory ring
// into a real product surface: history survives console restarts, and the recorded
// messages double as the ATTACHMENT ALLOWLIST for GET /api/file/<id>/<idx> (the
// download endpoint serves ONLY paths that arrived inside recorded messages — the
// console must never become an arbitrary file-read oracle, even behind Access).
//
// Layout: <IAPEER_ROOT>/runtimes/web/history/messages.jsonl — one ConsoleMessage per
// line, 0600 file / 0700 dirs (same privacy class as the telegram inbox). Rotation is
// size-based copy-rename: messages.jsonl → messages.jsonl.1 (one predecessor kept).
// On load the store reads the predecessor tail too, so rotation does not amputate the
// visible history or the allowlist after a restart.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'fs'
import { dirname, join } from 'path'
import { RUNTIME } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'
import type { ConsoleMessage } from './server.ts'

/** How many messages (tail) the store keeps in memory for queries. Bounded so a
 *  long-lived console cannot grow without limit; the JSONL on disk keeps more. */
export const HISTORY_MEMORY_MAX = 5000

/** Rotate the append log past this size (predecessor kept as .1). */
export const HISTORY_ROTATE_BYTES = 32 * 1024 * 1024

export function historyFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'runtimes', RUNTIME, 'history', 'messages.jsonl')
}

function parseLines(raw: string): ConsoleMessage[] {
  const out: ConsoleMessage[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const obj = JSON.parse(trimmed) as ConsoleMessage
      if (obj && typeof obj === 'object' && typeof obj.id === 'number' && typeof obj.text === 'string') {
        out.push(obj)
      }
    } catch {
      // A torn tail line (crash mid-append) is expected once per crash — skip it.
    }
  }
  return out
}

export interface HistoryQuery {
  peer?: string
  limit?: number
  /** Return only messages with id strictly below this (scroll-up pagination). */
  before?: number
}

/** Append-log backed message store. `load()` once at boot; `append()` per message
 *  (the MessageHub calls it via its persist hook). */
export class HistoryStore {
  private messages: ConsoleMessage[] = []
  private byId = new Map<number, ConsoleMessage>()
  lastId = 0

  constructor(
    private file: string,
    private rotateBytes = HISTORY_ROTATE_BYTES,
    private memoryMax = HISTORY_MEMORY_MAX,
  ) {}

  /** Read the predecessor (if any) + current log, keep the in-memory tail. Returns
   *  the number of messages loaded. Never throws on a corrupt line. */
  load(): number {
    const chunks: ConsoleMessage[] = []
    for (const path of [`${this.file}.1`, this.file]) {
      if (!existsSync(path)) continue
      try {
        chunks.push(...parseLines(readFileSync(path, 'utf8')))
      } catch {
        // Unreadable predecessor must not kill the console boot.
      }
    }
    chunks.sort((a, b) => a.id - b.id)
    this.messages = chunks.slice(-this.memoryMax)
    this.byId = new Map(this.messages.map(m => [m.id, m]))
    this.lastId = chunks.length ? chunks[chunks.length - 1].id : 0
    return this.messages.length
  }

  append(m: ConsoleMessage): void {
    this.messages.push(m)
    this.byId.set(m.id, m)
    if (this.messages.length > this.memoryMax) {
      const dropped = this.messages.splice(0, this.messages.length - this.memoryMax)
      for (const d of dropped) this.byId.delete(d.id)
    }
    if (m.id > this.lastId) this.lastId = m.id
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      if (existsSync(this.file) && statSync(this.file).size >= this.rotateBytes) {
        rmSync(`${this.file}.1`, { force: true })
        renameSync(this.file, `${this.file}.1`)
      }
      appendFileSync(this.file, `${JSON.stringify(m)}\n`, { mode: 0o600 })
    } catch {
      // Persistence is best-effort per message: a full disk must not break live chat.
      // The in-memory copy stays authoritative for this process's lifetime.
    }
  }

  get(id: number): ConsoleMessage | undefined {
    return this.byId.get(id)
  }

  query(q: HistoryQuery = {}): ConsoleMessage[] {
    const limit = Math.max(1, Math.min(1000, q.limit ?? 300))
    const filtered = this.messages.filter(
      m => (q.peer === undefined || m.peer === q.peer) && (q.before === undefined || m.id < q.before),
    )
    return filtered.slice(-limit)
  }

  size(): number {
    return this.messages.length
  }
}
