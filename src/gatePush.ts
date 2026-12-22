// A separate, opt-in local channel. Never register this route with the HTTP
// console: its loopback port may be projected through a reverse proxy.
import { readFileSync, writeFileSync, chmodSync, lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, isAbsolute, resolve } from 'node:path'
import { NAME_RE } from './constants.ts'
import type { MessageHub, ConsoleMessage } from './server.ts'

function reply(m: ConsoleMessage): boolean {
  return m.dir === 'in' && !m.kind && m.intelligence === 'artificial' &&
    NAME_RE.test(m.peer) && m.peer !== 'iapeer-system' && !!m.runtime &&
    NAME_RE.test(m.runtime) && m.runtime !== 'core' &&
    (!!m.text.trim() || !!m.attachments?.length)
}

// Pull only, after the gateway has found a consenting subscriber. Do not
// render markdown, read attachments, or include topics / diagnostics. This is
// an excerpt of user-visible text, not a general-purpose secret scrubber.
function excerpt(m: ConsoleMessage): { preview: string } | { reason: string } {
  if (!reply(m) || m.attachments?.length || m.topic === 'delivery-acceptance') return { reason: 'excluded' }
  const raw = m.text.slice(0, 1024).replace(/\r\n?|[\u2028\u2029]/g, '\n')
  // Never turn an envelope into an excerpt. Strip URL tokens before shortening,
  // including markup, query and fragment; reject ambiguous control characters.
  if (/<\/?(?:iap|attachments|message|msg)\b|\[iapeer\b|originalEnvelope|delivery-acceptance|[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/i.test(raw)) return { reason: 'unsafe' }
  const text = raw.split('\n').map(line => line
    .replace(/\[([^\[\]\n]+)\]\((?:https?:\/\/|www\.)[^\s()]+\)/gi, '$1')
    .split(/\s+/u).filter(word => word && !/(?:https?:\/\/|www\.)/i.test(word)).join(' '))
    .filter(Boolean).slice(0, 2).join('\n')
  if (!text) return { reason: 'empty' }
  if (/:\/\/|(?:mailto|data|file):|(?:^|[\s(])\//i.test(text)) return { reason: 'unsafe' }
  const chars = Array.from(text)
  return { preview: chars.length > 160 ? chars.slice(0, 159).join('') + '…' : text }
}

// A hard kill leaves a filesystem socket behind. Only reclaim the explicitly
// configured private socket on a positive refusal and unchanged inode. Never
// unlink on timeout, permission errors, an active listener or a different type.
async function reclaim(path: string) {
  const old = lstatSync(path, { throwIfNoEntry: false })
  if (!old) return
  if (!old.isSocket() || old.uid !== process.getuid?.() || (old.mode & 0o777) !== 0o600) {
    throw new Error('unsafe push socket')
  }
  const marker = path + '.owner'
  const file = lstatSync(marker)
  if (!file.isFile() || file.uid !== old.uid || file.size > 256 || (file.mode & 0o777) !== 0o600) {
    throw new Error('foreign socket marker')
  }
  const { pid, ino, dev } = JSON.parse(readFileSync(marker, 'utf8'))
  if (!Number.isSafeInteger(pid) || pid < 1 || old.ino !== ino || old.dev !== dev) throw new Error('foreign socket')
  try {
    process.kill(pid, 0)
    throw new Error('push socket in use')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
  }
  const refused = await new Promise<boolean>(resolve => {
    const socket = createConnection({ path })
    const finish = (dead: boolean) => { socket.destroy(); resolve(dead) }
    socket.once('connect', () => finish(false))
    // Bun on macOS returns ENOENT for a dead UDS even when lstat still finds it.
    socket.once('error', err => finish(['ECONNREFUSED', 'ENOENT'].includes((err as NodeJS.ErrnoException).code ?? '')))
    socket.setTimeout(300, () => finish(false))
  })
  const now = lstatSync(path)
  if (!refused || now.ino !== old.ino || now.dev !== old.dev || !now.isSocket()) {
    throw new Error('push socket occupied')
  }
  unlinkSync(path)
  unlinkSync(marker)
}

export async function startGatePush(path: string | undefined, hub: MessageHub) {
  if (!path) return
  const dir = dirname(path)
  const st = lstatSync(dir)
  if (!isAbsolute(path) || resolve(path) !== path || Buffer.byteLength(path) > 100 ||
      path.includes('\0') || realpathSync(dir) !== dir || !st.isDirectory() ||
      st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o700) throw new Error('unsafe push directory')
  await reclaim(path)

  let ready = false
  const encoder = new TextEncoder()
  const emitted = new WeakMap<ConsoleMessage, number>()
  const listeners = new Set<() => void>()
  const server = Bun.serve({
    unix: path,
    fetch(req) {
      const deny = (reason = 'missing') => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store', 'X-Preview-Reason': reason } })
      if (!ready || req.method !== 'GET' || req.headers.get('host') !== 'localhost' || req.headers.has('origin')) return deny()
      if (req.url !== 'http://localhost/api/gate-push/events') {
        const match = /^http:\/\/localhost\/api\/gate-push\/preview\/([1-9][0-9]{0,15})$/.exec(req.url)
        if (!match) return deny()
        const id = Number(match[1])
        const m = Number.isSafeInteger(id) && hub.find(id)
        if (!m || (emitted.get(m) ?? 0) <= performance.now()) return deny()
        const result = excerpt(m)
        if ('reason' in result) return deny(result.reason)
        const { preview } = result
        return Response.json({ id, peer: m.peer, preview }, { headers: { 'Cache-Control': 'no-store' } })
      }
      let close: () => void
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          // Never wait for a subscriber. Drop a stalled stream instead of queueing history.
          const send = (line: string) => {
            try {
              if ((controller.desiredSize ?? 0) <= 0) { close(); controller.close(); return }
              controller.enqueue(encoder.encode(line))
            } catch { close() }
          }
          const off = hub.subscribe(m => {
            if (!reply(m)) return
            emitted.set(m, performance.now() + 15_000)
            send('event: message\ndata: ' + JSON.stringify({ id: m.id, peer: m.peer }) + '\n\n')
          })
          const ping = setInterval(() => send(': ping\n\n'), 4000)
          close = () => { clearInterval(ping); off(); listeners.delete(close) }
          listeners.add(close)
          send(': ready\n\n')
        },
        cancel() { close() },
      }, { highWaterMark: 128 })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } })
    },
  })
  const bound = lstatSync(path)
  try {
    if (!bound.isSocket() || bound.uid !== process.getuid?.()) throw new Error('unexpected socket')
    chmodSync(path, 0o600)
    writeFileSync(path + '.owner', JSON.stringify({pid: process.pid, ino: bound.ino, dev: bound.dev}),
      { flag: 'wx', mode: 0o600 })
    ready = true
  } catch (e) {
    server.stop(true)
    throw e
  }
  return () => {
    if (!ready) return
    ready = false
    for (const close of listeners) close()
    unlinkSync(path + '.owner')
    server.stop(true)
    const now = lstatSync(path, { throwIfNoEntry: false })
    if (now?.ino === bound.ino && now.dev === bound.dev) unlinkSync(path)
  }
}
