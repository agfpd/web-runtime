import { test, expect, afterEach } from 'bun:test'
import { appendFileSync, chmodSync, mkdtempSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, unlinkSync } from 'fs'
import { createConnection } from 'node:net'
import { dirname, join } from 'path'
import { assessmentId, assessmentRoot, WebIngress } from '../src/assessment.ts'
import { startConsoleServer, MessageHub } from '../src/server.ts'
import { ActivityEngine, backfillCurrentTurn, createRichReader, inboundForCurrentTurn, paneLogPathFor } from '../src/activity.ts'
import { TurnStore } from '../src/history.ts'
import { noteFleetSnapshot } from '../src/opencode.ts'

const dirs: string[] = []
function put(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value) + '\n')
}
function sandbox() {
  const home = mkdtempSync('/tmp/web-assessment-')
  dirs.push(home)
  const env = { HOME: home, IAPEER_ROOT: join(home, 'root'), WEB_RUNTIME_IAPEER_BIN: '/usr/bin/false' }
  const root = assessmentRoot(env)
  const enable = () => put(join(root, 'enabled.json'), { v: 1, enabled: true })
  const file = join(root, 'ingress/web.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  return { home, root, env, enable, file, read }
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  noteFleetSnapshot({ peers: [] })
})
const id = 'a00fcb88-348c-42d7-ad6f-36b8cae27e0e'
const marker = '[iapeer assessment v1 id=' + id + ']\n'
const wire = '<iap from="relay" runtime="claude">\nReply via send_to_peer.\n<msg><![CDATA[' + marker + 'quote]]></msg>\n</iap>'

test('exact native framing only', () => {
  expect(assessmentId(marker)).toBe(id)
  for (const x of [wire, ' ' + marker, marker.trim(), marker.replace(id, id.toUpperCase()), marker.replace('\n', '\r\n')])
    expect(assessmentId(x)).toBeUndefined()
})

test('observer opt-in, heartbeat, gap, stop, restart, disable and write failure recovery', () => {
  const { root, enable, file, read } = sandbox()
  let now = 100
  const w = new WebIngress(root, () => now)
  w.beat()
  w.input('relay')
  expect(existsSync(root)).toBeFalse()
  enable()
  w.beat()
  expect(read()).toMatchObject({ healthySinceMs: 100, lastUserMs: 0, byPeer: {} })
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(statSync(dirname(file)).mode & 0o777).toBe(0o700)
  now += 15000
  w.input('relay')
  expect(read()).toMatchObject({ updatedMs: now, healthySinceMs: 100, byPeer: { relay: now } })
  now += 45001
  w.beat()
  expect(read().healthySinceMs).toBe(now)
  w.stop()
  expect(read().healthySinceMs).toBe(0)
  const next = new WebIngress(root, () => ++now)
  next.beat()
  expect(read()).toMatchObject({ healthySinceMs: now, byPeer: { relay: 15100 } })
  rmSync(dirname(file), { recursive: true })
  writeFileSync(dirname(file), 'blocked')
  next.input('other')
  const failed = now
  unlinkSync(dirname(file))
  next.beat()
  expect(read()).toMatchObject({ healthySinceMs: now, byPeer: { relay: 15100, other: failed }, lastUserMs: failed })
  unlinkSync(join(root, 'enabled.json'))
  next.beat()
  expect(read().healthySinceMs).toBe(0)
  next.stop()
})

test('HTTP observation precedes unresolved/rejected delivery and STT; reads never count', async () => {
  const { env, enable, read, file } = sandbox()
  enable()
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  let seen = 0
  let voice = 0
  const server = startConsoleServer({
    env, port: 0, owner: 'operator', hub: new MessageHub(),
    send: async () => {
      seen = read().byPeer.relay
      entered.resolve()
      await gate.promise
      return { ok: false }
    },
    stt: async () => {
      voice = read().byPeer.voice
      return { ok: false, status: 502, error: 'offline' }
    },
  })
  const base = 'http://127.0.0.1:' + server.port + '/api/'
  try {
    await fetch(base + 'turns?peer=relay')
    expect(read().lastUserMs).toBe(0)
    const pending = fetch(base + 'send', { method: 'POST', body: JSON.stringify({ peer: 'relay', message: 'secret' }) })
    await entered.promise
    expect(seen).toBeGreaterThan(0)
    gate.resolve()
    expect(await (await pending).json()).toMatchObject({ ok: false })
    expect(read().lastUserMs).toBe(seen)
    const form = new FormData()
    form.set('peer', 'voice')
    form.set('file', new File(['secret'], 'a.wav'))
    await fetch(base + 'voice/stt', { method: 'POST', body: form })
    expect(voice).toBeGreaterThanOrEqual(seen)
    await fetch(base + 'send', { method: 'POST', headers: { 'X-Iapeer-Peer': 'upload', 'Content-Type': 'multipart/form-data' }, body: 'bad' })
    expect(read().byPeer.upload).toBeGreaterThan(0)
    expect(readFileSync(file, 'utf8')).not.toContain('secret')
  } finally { gate.resolve(); server.stop(true) }
})

for (const runtime of ['codex', 'claude', 'opencode']) {
  test(runtime + ': wake, hidden turn, restart, quoted real overlap, late parented output and durable history', () => {
    const { env, enable, home, root } = sandbox()
    enable()
    const peer = 'relay'
    const sessionId = 'session'
    const identity = runtime + '-' + peer
    const cwd = '/sandbox'
    put(join(env.IAPEER_ROOT, 'peers-profiles.json'), { peers: [{ personality: peer, cwd, default_runtime: runtime }] })
    const active = join(root, 'active', identity + '.json')
    const atMs = Date.now()
    const record = { v: 1, id, identity, sessionId, atMs, expiresMs: atMs + 60000, source: 'night' }
    put(active, record)
    const oc = runtime === 'opencode'
    const claude = runtime === 'claude'
    const path = join(home, oc ? 'events.jsonl' : claude ? '.claude/projects/-sandbox/session.jsonl' : '.codex/sessions/rollout-session.jsonl')
    noteFleetSnapshot({ peers: [{ personality: peer, runtimes: [{ runtime, private_dir: home }] }] })
    put(path, oc ? {} : claude ? { sessionId } : { type: 'session_meta', payload: { cwd, id: sessionId } })
    const pane = paneLogPathFor(peer, runtime, env)
    const state = join(home, 'state.json')
    if (oc) put(state, { schema: 1, sessionID: sessionId, status: 'busy' })
    else put(pane, {})
    let seq = 0
    const row = (type: string, content: object) => {
      const ms = atMs + ++seq
      const x = oc ? { type, properties: content, schema: 1, seq, sessionID: sessionId, time: ms }
        : { type, timestamp: new Date(ms).toISOString(), ...(claude ? { sessionId, ...content } : { payload: content }) }
      appendFileSync(path, JSON.stringify(x) + '\n')
    }
    function input(key: string, text: string) {
      if (oc) {
        row('message.part.updated', { part: { type: 'text', messageID: key, id: key + '-part', text } })
        row('message.updated', { info: { role: 'user', id: key } })
      } else if (claude) row('user', { uuid: key, message: { content: text } })
      else {
        row('event_msg', { type: 'task_started', turn_id: key })
        row('event_msg', { type: 'item_completed', turn_id: key, item: { type: 'UserMessage', content: [{ type: 'text', text }] } })
      }
    }
    function output(key: string, text: string) {
      if (oc) {
        row('message.updated', { info: { role: 'assistant', id: text, parentID: key, tokens: { input: 99 }, time: { completed: 1 } } })
        row('message.part.updated', { part: { type: 'text', messageID: text, id: text + '-part', text, time: { end: 1 } } })
      } else if (claude) row('assistant', { parentUuid: key, uuid: text, message: { content: [{ type: 'text', text }] } })
      else row('event_msg', { type: 'agent_message', message: text, turn_id: key })
    }
    function tool(key: string, label: string) {
      if (oc) {
        row('message.updated', { info: { role: 'assistant', id: label, parentID: key, time: { completed: 1 } } })
        row('message.part.updated', { part: { type: 'tool', messageID: label, id: label + '-part',
          tool: 'read', callID: label, state: { status: 'completed', input: { filePath: label }, output: label } } })
      } else if (claude) {
        row('assistant', { parentUuid: key, uuid: label, message: { content: [{ type: 'tool_use', id: label, name: 'Read', input: { file_path: label } }] } })
        row('user', { parentUuid: label, message: { content: [{ type: 'tool_result', tool_use_id: label, content: label }] } })
      } else {
        row('response_item', { type: 'function_call', name: 'read', call_id: label, arguments: JSON.stringify({ file: label }) })
        row('response_item', { type: 'function_call_output', call_id: label, output: label })
      }
    }
    const live: any[] = []
    const stored: any[] = []
    const history = join(home, 'turns.jsonl')
    const store = new TurnStore(history)
    const engine = new ActivityEngine({ env, onTurnComplete: t => { stored.push(t); store.append(t) } })
    function projected() {
      const rt = { runtime, activity: 'working', status: 'live' }
      const other = { runtime: oc ? 'claude' : 'opencode', activity: 'working' }
      engine.projectFleet({ peers: [{ personality: peer, runtimes: [rt, other], last_active_ms: atMs, last_active_runtime: runtime }] })
      expect(other.activity).toBe('working')
      return rt.activity
    }
    const tick = () => (engine as any).tick((engine as any).watchers.get(peer))
    try {
      engine.subscribe(peer, e => live.push(e))
      tick()
      expect(live).toEqual([])
      expect(projected()).toBeUndefined()
      put(active, { ...record, sessionId: 'other' })
      expect(projected()).toBe('working')
      put(active, { ...record, expiresMs: atMs })
      expect(projected()).toBe('working')
      put(active, record)
      if (oc) row('message.updated', { info: { role: 'assistant', id: 'early-role', parentID: 'assessment', time: { completed: 1 } } })
      input('assessment', marker + 'private ' + wire)
      if (oc) row('message.part.updated', { part: { type: 'text', messageID: 'early-role', id: 'early-part', text: 'private-early', time: { end: 1 } } })
      tool('assessment', 'private-call')
      output('assessment', 'private')
      tick()
      unlinkSync(active)
      tick()
      expect(engine.summarySnapshot()).toEqual([])
      expect(live).toEqual([])
      expect(inboundForCurrentTurn(path, runtime)).toBeUndefined()
      expect(backfillCurrentTurn(path, runtime)).toEqual([])
      const resumed = createRichReader(path, runtime)!
      output('assessment', 'private-restart')
      expect(resumed.poll()).toEqual([])
      put(active, record)
      input('real', wire)
      tool('real', 'visible-call')
      output('real', 'answer')
      output('assessment', 'private-late')
      tick()
      expect(projected()).toBe('working')
      expect(engine.summarySnapshot()).toMatchObject([{ peer, busy: true }])
      expect(live.filter(e => e.kind === 'tool').map(e => e.callId)).toEqual(['visible-call'])
      expect(live.filter(e => e.kind === 'tool-result').map(e => e.output)).toEqual(['visible-call'])
      expect(live.some(e => e.body === marker + 'quote')).toBeTrue()
      expect(live.filter(e => e.text)).toMatchObject([{ text: 'answer' }])
      const replay: any[] = []
      engine.subscribe(peer, e => replay.push(e))
      expect(replay).toEqual(live)
      unlinkSync(active)
      if (oc) put(state, { schema: 1, sessionID: sessionId, status: 'idle' })
      else unlinkSync(pane)
      tick()
      expect(stored).toHaveLength(1)
      expect(new TurnStore(history).load()).toBe(1)
      expect(readFileSync(history, 'utf8')).not.toContain('private')
      for (const data of [live, stored, resumed.poll(), backfillCurrentTurn(path, runtime)]) {
        expect(JSON.stringify(data)).not.toContain('private')
        expect(JSON.stringify(data)).toContain('answer')
        expect(JSON.stringify(data)).toContain('visible-call')
      }
    } finally { engine.stop() }
  })
}

function probe(path: string, nonce = id): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = createConnection(path)
    let reply = ''
    s.setTimeout(1000, () => s.destroy(new Error('timeout')))
    s.on('connect', () => {
      s.write('{"v":1,')
      setTimeout(() => s.write('"nonce":"' + nonce + '"}\n'), 2)
    })
    s.on('data', data => reply += data.toString())
    s.on('error', reject)
    s.on('end', () => resolve(reply))
  })
}

test('live Unix challenge defeats a fresh but unwritable healthy heartbeat', async () => {
  const { root, file, read, enable } = sandbox()
  const path = join(root, 'web.sock')
  let now = 100
  const w = new WebIngress(root, () => now)
  enable()
  w.beat()
  try {
    expect(statSync(path).isSocket()).toBeTrue()
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const before = read()
    expect(before.healthySinceMs).toBe(100)
    now = 101
    expect(await probe(path)).toBe(JSON.stringify({ ...before, updatedMs: now, nonce: id }) + '\n')
    expect(await probe(path, 'bad')).toBe('')
    chmodSync(dirname(file), 0o500)
    try {
      now = 102
      w.input('relay')
      expect(read()).toEqual(before)
      now = 103
      expect(JSON.parse(await probe(path))).toEqual({ ...before, updatedMs: 103, nonce: id,
        healthySinceMs: 0, lastUserMs: 102, byPeer: { relay: 102 } })
      expect(read()).toEqual(before)
    } finally { chmodSync(dirname(file), 0o700) }
    now = 104
    w.beat()
    expect(JSON.parse(await probe(path))).toMatchObject({ healthySinceMs: 104, lastUserMs: 102 })
    now += 45001
    expect(JSON.parse(await probe(path)).healthySinceMs).toBe(0)
    w.beat()
    unlinkSync(join(root, 'enabled.json'))
    expect(JSON.parse(await probe(path)).healthySinceMs).toBe(0)
    w.beat()
    expect(existsSync(path)).toBeFalse()
  } finally { w.stop() }
})

test('socket refuses oversized UTF-8 paths, preserves unrelated files', () => {
  const { root, enable, read } = sandbox()
  enable()
  const path = join(root, 'web.sock')
  writeFileSync(path, 'unrelated')
  const w = new WebIngress(root)
  w.beat()
  expect(read().healthySinceMs).toBe(0)
  w.stop()
  expect(readFileSync(path, 'utf8')).toBe('unrelated')
  const long = join(root, 'я'.repeat(30))
  put(join(long, 'enabled.json'), { v: 1, enabled: true })
  const other = new WebIngress(long)
  other.beat()
  expect(existsSync(join(long, 'web.sock'))).toBeFalse()
  expect(JSON.parse(readFileSync(join(long, 'ingress/web.json'), 'utf8')).healthySinceMs).toBe(0)
  other.stop()
})
