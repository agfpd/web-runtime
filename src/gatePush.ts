// A separate, opt-in local channel. Never register this route with the HTTP
// console: its loopback port may be projected through a reverse proxy.
import { readFileSync, writeFileSync, chmodSync, lstatSync, realpathSync, unlinkSync, linkSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, isAbsolute, resolve } from 'node:path'
import { NAME_RE } from './constants.ts'
import { restricted } from './visibility.ts'
import type { MessageHub, ConsoleMessage } from './server.ts'

function reply(m: ConsoleMessage): boolean {
  return m.dir === 'in' && !m.kind && m.intelligence === 'artificial' &&
    NAME_RE.test(m.peer) && m.peer !== 'iapeer-system' && !!m.runtime &&
    NAME_RE.test(m.runtime) && m.runtime !== 'core' && m.topic !== 'delivery-acceptance' &&
    (!!m.text.trim() || !!m.attachments?.length)
}

// Pull only, after the gateway has found a consenting subscriber. Do not
// render markdown, read attachments, or include topics / diagnostics. This is
// an excerpt of user-visible text, not a general-purpose secret scrubber.
function excerpt(m: ConsoleMessage): { preview: string } | { reason: string } {
  if (!reply(m)) return { reason: 'excluded' }
  // The caption is the ordinary message body. Only the fact of attachment
  // is needed, and even the fixed fallback goes through the preview grant.
  const neutral = { preview: m.attachments?.length ? 'Вложение' : 'Новое сообщение' }
  if(m.text.includes(':codex-file-citation{'))return neutral
  const raw = m.text.slice(0, 1024).replace(/\r\n?|[\u2028\u2029]/g, '\n')
  // Never turn an envelope into an excerpt. Strip URL tokens before shortening,
  // including markup, query and fragment; reject ambiguous control characters.
  if (/<\/?(?:iap|attachments|message|msg)\b|\[iapeer\b|originalEnvelope|delivery-acceptance|[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/i.test(raw)) return neutral
  const lines: string[] = []
  for (const source of raw.split('\n')) {
    const words = source.replace(/\[([^\[\]\n]+)\]\((?:https?:\/\/|www\.)[^\s()]+\)/gi, '$1')
      .split(/\s+/u).filter(word => word && !/(?:https?:\/\/|www\.)/i.test(word))
    if (!words.length) continue
    // Classify whole tokens before truncation. Ordinary counts (5/5, 24/7)
    // aren't paths. Never skip ahead into the continuation of a filename.
    const cut = words.findIndex(word => !/^[("«]*\d+\/\d+[)"».,!?;:]*$/.test(word) &&
      /[\\/]|%(?:2f|5c)|(?:mailto|data|file):|\.\d*\p{L}|\b[a-f0-9]{64}\b/iu.test(word))
    let prefix = (cut < 0 ? words : words.slice(0, cut)).join(' ')
    // When the start of a name is ambiguous (e.g. a multi-word label),
    // retain complete sentences only. Absolute paths have a clear boundary.
    if (cut >= 0 && !/^(?:~|[a-z]:)?[\\/]/i.test(words[cut]!)) {
      prefix = prefix.match(/^.*[.!?…](?= |$)/u)?.[0] ?? ''
    }
    if (!prefix || restricted(prefix)) break
    lines.push(prefix)
    if (cut >= 0 || lines.length === 2) break
  }
  if (!lines.length) return neutral
  const text = lines.join('\n')
  const chars = Array.from(text)
  return { preview: chars.length > 160 ? chars.slice(0, 159).join('') + '…' : text }
}

// A hard kill leaves a filesystem socket behind. Only reclaim the explicitly
// configured private socket on a positive refusal and unchanged inode. Never
// unlink on timeout, permission errors, an active listener or a different type.
function inspect(path: string) {
  const old = lstatSync(path)
  if (!old.isSocket() || old.uid !== process.getuid?.() || (old.mode & 0o777) !== 0o600) {
    throw new Error('unsafe push socket')
  }
  const marker = path + '.owner'
  const file = lstatSync(marker)
  if (!file.isFile() || file.uid !== old.uid || file.dev !== old.dev || file.nlink !== 1 ||
      file.size > 256 || (file.mode & 0o777) !== 0o600) {
    throw new Error('foreign socket marker')
  }
  const raw = readFileSync(marker, 'utf8')
  const { pid, ino, dev, witness } = JSON.parse(raw)
  if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(dev) ||
      !Number.isSafeInteger(ino) || old.ino !== ino) throw new Error('foreign socket')
  // st_dev can change across boots. A private hard link created at bind
  // pins the exact socket inode; compare both names on the *current* mount.
  // Legacy markers have no independent evidence: never relax their dev check.
  let link: string | undefined
  if (witness === undefined) {
    if (old.dev !== dev || old.nlink !== 1) throw new Error('foreign socket')
  } else {
    if (typeof witness !== 'string' || !/^[a-f0-9]{32}$/.test(witness)) throw new Error('bad witness')
    link = marker + '.' + witness
    const pin = lstatSync(link)
    if (!pin.isSocket() || old.nlink !== 2 || pin.dev !== old.dev || pin.ino !== ino) throw new Error('foreign socket')
  }
  return { old, file, raw, pid, link }
}

async function reclaim(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  const { old, file, raw, pid, link } = inspect(path)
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
  const now = inspect(path)
  if (!refused || now.old.ino !== old.ino || now.old.dev !== old.dev ||
      now.file.ino !== file.ino || now.raw !== raw) {
    throw new Error('push socket occupied')
  }
  unlinkSync(path)
  if (link) unlinkSync(link)
  unlinkSync(path + '.owner')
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
          const off = hub.subscribe((m,notify) => {
            if (!notify||!reply(m)) return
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
  const witness = crypto.randomUUID().replaceAll('-', '')
  const link = path + '.owner.' + witness
  const removeLink = () => {
    const pin = lstatSync(link, { throwIfNoEntry: false })
    if (pin?.dev === bound.dev && pin.ino === bound.ino && pin.isSocket()) unlinkSync(link)
  }
  let linked = false
  try {
    if (!bound.isSocket() || bound.uid !== process.getuid?.()) throw new Error('unexpected socket')
    chmodSync(path, 0o600)
    linkSync(path, link)
    linked = true
    writeFileSync(path + '.owner', JSON.stringify({pid: process.pid, ino: bound.ino, dev: bound.dev, witness}),
      { flag: 'wx', mode: 0o600 })
    ready = true
  } catch (e) {
    server.stop(true)
    if (linked) removeLink()
    throw e
  }
  return () => {
    if (!ready) return
    ready = false
    for (const close of listeners) close()
    unlinkSync(path + '.owner')
    removeLink()
    server.stop(true)
    const now = lstatSync(path, { throwIfNoEntry: false })
    if (now?.ino === bound.ino && now.dev === bound.dev) unlinkSync(path)
  }
}
