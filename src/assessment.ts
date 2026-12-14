import { chmodSync, existsSync, lstatSync, readFileSync, unlinkSync } from 'fs'
import { createConnection } from 'node:net'
import { join } from 'path'
import { NAME_RE } from './constants.ts'
import { writeJsonAtomic } from './fsAtomic.ts'
import { resolveIapeerRoot } from './manifest.ts'

const UUID = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const header = new RegExp('^\\[iapeer assessment v1 id=(' + UUID + ')\\]\\n')
export function assessmentId(text: string): string | undefined {
  return header.exec(text)?.[1]
}

export function assessmentRoot(env: NodeJS.ProcessEnv): string {
  return join(resolveIapeerRoot(env), 'state', 'iapeer', 'assessment-v1')
}

function enabled(root: string): boolean {
  try {
    const x = JSON.parse(readFileSync(join(root, 'enabled.json'), 'utf8'))
    return x?.v === 1 && x.enabled === true
  } catch { return false }
}

function timestamp(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

/** Single writer. A failed publication breaks continuity, NOT message delivery.
 * Keep observed maxima in memory until a successful retry. */
export class WebIngress {
  private timer?: ReturnType<typeof setInterval>
  private since = 0
  private updated = 0
  private last = 0
  private byPeer: Record<string, number> = Object.create(null)
  private file: string
  private loaded = false
  private stopped = false
  private listener?: Bun.UnixSocketListener<string | null>
  private probing = false

  constructor(private root: string, private now = Date.now) {
    this.file = join(root, 'ingress', 'web.json')
  }

  private restore() {
    try {
      const old = JSON.parse(readFileSync(this.file, 'utf8'))
      if (old?.v === 1 && old.source === 'web') {
        if (timestamp(old.lastUserMs)) this.last = Math.max(this.last, old.lastUserMs)
        for (const [peer, ms] of Object.entries(old.byPeer ?? {})) {
          if (NAME_RE.test(peer) && timestamp(ms)) this.merge(peer, ms)
        }
      }
    } catch (e: any) {
      if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e
    }
    this.loaded = true
  }

  private merge(peer: string, ms: number) {
    this.byPeer[peer] = Math.max(this.byPeer[peer] ?? 0, ms)
    this.last = Math.max(this.last, ms)
  }

  private snapshot(now: number) {
    return { v: 1, source: 'web', updatedMs: now, healthySinceMs: this.since,
      lastUserMs: this.last, byPeer: this.byPeer }
  }

  private publish(now: number) {
    writeJsonAtomic(this.file, this.snapshot(now))
    this.updated = now
  }

  private invalidate(now: number) {
    this.since = 0
    try { this.publish(now) } catch {
      try { unlinkSync(this.file) } catch {}
    }
  }

  /** A probe is not a heartbeat. Never restore from disk or advance
   * updated/since here: a recent file can outlive a failed publication. */
  private reply(line: string): string {
    const q = JSON.parse(line)
    if (q?.v !== 1 || typeof q.nonce !== 'string' || !uuid.test(q.nonce)) return ''
    const now = this.now()
    if (this.stopped || !this.loaded || !enabled(this.root) ||
        now < this.updated || now - this.updated > 45_000) this.since = 0
    return JSON.stringify({ ...this.snapshot(now), nonce: q.nonce }) + '\n'
  }

  private listen() {
    if (this.listener || this.probing) return
    const unix = join(this.root, 'web.sock')
    if (Buffer.byteLength(unix) >= 104) throw new Error('assessment socket path too long')
    if (existsSync(unix)) {
      // A crashed process leaves its socket behind. Never unlink a live
      // endpoint, another uid's file, a symlink or a replacement inode.
      const prev = lstatSync(unix)
      if (!prev.isSocket() || prev.uid !== process.getuid?.()) return
      const probe = createConnection(unix)
      this.probing = true
      probe.setTimeout(1000, () => probe.destroy())
      probe.once('connect', () => probe.destroy())
      probe.once('close', () => { this.probing = false })
      probe.once('error', (err: NodeJS.ErrnoException) => {
        // Bun on macOS reports ENOENT for a stale socket even when
        // lstat still sees the same socket inode after the failed connect.
        if ((err.code !== 'ECONNREFUSED' && err.code !== 'ENOENT') || !this.timer || this.stopped) return
        try {
          const cur = lstatSync(unix)
          if (cur.dev !== prev.dev || cur.ino !== prev.ino || !cur.isSocket()) return
          unlinkSync(unix)
          this.probing = false
          this.beat()
        } catch {}
      })
      return
    }
    const mask = process.umask(0o177)
    try {
      const listener = Bun.listen<string | null>({ unix, socket: {
        open(s) { s.data = ''; s.timeout(1) },
        timeout(s) { s.terminate() },
        error(s) { s.terminate() },
        data: (s, bytes) => {
          if (s.data === null || s.data.length + bytes.length > 256) return s.terminate()
          s.data += bytes.toString('utf8')
          const nl = s.data.indexOf('\n')
          if (nl < 0) return
          try {
            const answer = nl === s.data.length - 1 ? this.reply(s.data) : ''
            s.data = null
            s.end(answer)
          } catch { s.terminate() }
        },
      } })
      try {
        chmodSync(unix, 0o600)
        listener.unref()
        this.listener = listener
      } catch (e) { listener.stop(true); throw e }
    } finally { process.umask(mask) }
  }

  beat(peer?: string, user = false) {
    if (this.stopped) return
    const now = this.now()
    if (!this.timer && !enabled(this.root)) return
    // Once observing, advance memory before even checking the opt-in file.
    if (user) {
      this.last = Math.max(this.last, now)
      if (peer && NAME_RE.test(peer)) this.merge(peer, now)
    }
    if (this.timer && !enabled(this.root)) return this.pause()
    this.timer ??= setInterval(() => this.beat(), 15_000).unref()
    try { this.listen() } catch { this.since = 0 }
    try {
      if (this.loaded && !existsSync(this.file)) this.since = 0
      if (!this.loaded) this.restore()
      if (!this.listener) this.since = 0
      else if (!this.since || now < this.updated || now - this.updated > 45_000) this.since = now
      this.publish(now)
    } catch {
      this.since = 0
      if (this.loaded) this.invalidate(now)
    }
  }

  input(peer?: string) { this.beat(peer, true) }

  private pause() {
    clearInterval(this.timer)
    this.timer = undefined
    this.listener?.stop(true)
    this.listener = undefined
    if (this.loaded) this.invalidate(this.now())
    this.loaded = false
  }

  stop() {
    this.stopped = true
    if (this.timer) this.pause()
  }
}

export interface ActiveAssessment {
  id: string
  sessionId: string
  atMs: number
}

const uuid = new RegExp('^' + UUID + '$')
export function activeAssessment(env: NodeJS.ProcessEnv, peer: string, runtime: string): ActiveAssessment | undefined {
  if (!NAME_RE.test(peer) || !NAME_RE.test(runtime)) return
  const root = assessmentRoot(env)
  const identity = runtime + '-' + peer
  const path = join(root, 'active', identity + '.json')
  if (!existsSync(path)) return
  try {
    const a = JSON.parse(readFileSync(path, 'utf8'))
    const now = Date.now()
    if (a?.v === 1 && a.identity === identity && typeof a.id === 'string' && uuid.test(a.id) &&
        typeof a.sessionId === 'string' && a.sessionId && timestamp(a.atMs) && timestamp(a.expiresMs) &&
        a.atMs <= now && now < a.expiresMs && (a.source === 'night' || a.source === 'before-sleep') && enabled(root)) return a
  } catch {}
}

/** One transcript, never a peer-wide mute. Only native user carriers may
 * change the default; explicit ancestry beats temporal proximity. */
export class AssessmentTrace {
  session?: string
  id?: string
  realAt = 0
  private hidden = new Set<string>()
  private visible = new Set<string>()

  bind(session: unknown) {
    if (typeof session !== 'string' || !session || session === this.session) return
    if (this.session) {
      this.hidden.clear()
      this.visible.clear()
      this.id = undefined
      this.realAt = 0
    }
    this.session = session
  }

  input(text: string, at?: number, key?: string) {
    this.id = assessmentId(text)
    this.realAt = this.id ? 0 : at ?? 0
    this.remember(key, !!this.id)
  }

  remember(key: unknown, hidden: boolean) {
    if (typeof key !== 'string' || !key) return
    const to = hidden ? this.hidden : this.visible
    const other = hidden ? this.visible : this.hidden
    other.delete(key)
    to.add(key)
    if (to.size > 4096) to.delete(to.values().next().value!)
  }

  suppress(parent?: string): boolean {
    if (parent && this.hidden.has(parent)) return true
    if (parent && this.visible.has(parent)) return false
    return !!this.id
  }

  quiet(active?: ActiveAssessment): boolean {
    if (!active) return !!this.id
    if (this.session && active.sessionId !== this.session) return !!this.id
    return this.id === active.id || this.realAt < active.atMs
  }
}
