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
  const listeners = new Set<() => void>()
  const server = Bun.serve({
    unix: path,
    fetch(req) {
      if (!ready || req.method !== 'GET' || req.url !== 'http://localhost/api/gate-push/events' ||
          req.headers.get('host') !== 'localhost' || req.headers.has('origin')) {
        return new Response(null, { status: 404 })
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
            if (reply(m)) send('event: message\ndata: ' + JSON.stringify({ id: m.id, peer: m.peer }) + '\n\n')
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
