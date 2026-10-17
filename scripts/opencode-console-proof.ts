#!/usr/bin/env bun
// Isolated end-to-end proof: REAL native OpenCode + the REAL core producer plugin →
// this console's activity engine → durable turns + live SSE (+ optional browser).
//
//   OPENCODE_BIN=/path/to/opencode bun scripts/opencode-console-proof.ts <iapeer-core-dir> \
//     [--seed-config <installed opencode config dir>] [--keep] [--hold]
//
// <iapeer-core-dir> is an @agfpd/iapeer checkout/snapshot: its src/opencode/{config,
// control}.ts and iapeer-plugin.mjs are IMPORTED, not copied — the producer is the
// core's own code. What this proof does NOT cover, by construction:
//   • delivery through the daemon (routeSend/wake/queue) — messages are delivered via
//     the plugin control socket exactly like the core adapter's `deliver` op;
//   • the Fleet panel's liveness — a static stub lists the peer so the UI can open it;
//   • the producer's supervisor duties (SIGKILL → stopped).
// Nothing touches the host: fresh HOME/XDG/IAPEER root, synthetic loopback provider,
// ephemeral ports, no network beyond 127.0.0.1. `--hold` keeps everything running
// (and prints the console URL) for a browser smoke; Ctrl+C tears it down.

import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const core = resolve(process.argv[2] ?? '')
const bin = process.env.OPENCODE_BIN
const hold = process.argv.includes('--hold')
assert.ok(existsSync(join(core, 'src/opencode/config.ts')), 'usage: opencode-console-proof.ts <iapeer-core-dir>')
assert.ok(bin && existsSync(bin), 'set OPENCODE_BIN to the native opencode executable')
const { composeOpencodeConfig, opencodePaths, OPENCODE_PLUGIN_SOURCE, writeOpencodePlugin } = await import(join(core, 'src/opencode/config.ts'))
const { opencodeControl } = await import(join(core, 'src/opencode/control.ts'))

const pkg = resolve(import.meta.dir, '..')
const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-opencode-proof-'))
const rootDir = join(tmp, 'iapeer')
const home = join(tmp, 'home')
const cwd = join(tmp, 'probe-cwd')
const ownerDir = join(tmp, 'proof-owner')
for (const d of [rootDir, home, cwd, join(ownerDir, '.iapeer')]) mkdirSync(d, { recursive: true })
// --seed-config <dir>: an installed OpenCode config dir (with @opencode-ai/plugin in
// node_modules). Without it a cold HOME makes OpenCode npm-install that package
// before loading any external plugin — readiness would then depend on the network.
const seedAt = process.argv.indexOf('--seed-config')
if (seedAt > 0) cpSync(resolve(process.argv[seedAt + 1]!), join(home, 'config', 'opencode'), { recursive: true })
const personality = 'probe'
const identity = `opencode-${personality}`
const paths = opencodePaths(personality, { rootDir })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const children: ChildProcess[] = []
const servers: { stop: (force?: boolean) => void }[] = []

async function freePort(): Promise<number> {
  const s = createServer()
  await new Promise<void>((res, rej) => { s.once('error', rej); s.listen(0, '127.0.0.1', () => res()) })
  const port = (s.address() as { port: number }).port
  await new Promise<void>(res => s.close(() => res()))
  return port
}
async function until<T>(what: string, f: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 30000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await f()
    if (v) return v
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${what}`)
}
const results: { check: string; ok: boolean; detail?: unknown }[] = []
function check(name: string, ok: boolean, detail?: unknown) {
  results.push({ check: name, ok, ...(detail !== undefined ? { detail } : {}) })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 400) : ''}`)
}

// ── synthetic OpenAI-compatible provider ───────────────────────────────────────
// RUN_TOOL in the latest user text → a real `bash` tool call; after the tool
// result → a final text quoting it. SLOW → the tool call is held 3 s (mid-turn window).
const wire: any[] = []
const provider = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const body = await req.json() as any
    wire.push(body)
    const msgs: any[] = body.messages ?? []
    const last = msgs.at(-1)
    const lastUser = JSON.stringify(msgs.filter(m => m.role === 'user').at(-1)?.content ?? '')
    const id = 'chatcmpl-' + wire.length
    const chunk = (delta: any, finish: string | null, usage?: any) =>
      'data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'synthetic', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) }) + '\n\n'
    const usage = { prompt_tokens: 1200 + wire.length, completion_tokens: 7, total_tokens: 1207 + wire.length }
    const stream = new ReadableStream({
      async start(c) {
        const enc = new TextEncoder()
        const put = (s: string) => c.enqueue(enc.encode(s))
        if (last?.role === 'tool') {
          const seen = typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
          put(chunk({ role: 'assistant', content: 'TOOL_RESULT_SEEN ' }, null))
          put(chunk({ content: seen.includes('PROOF_TOOL_OUTPUT') ? 'PROOF_TOOL_OUTPUT' : 'MISSING' }, null))
          put(chunk({}, 'stop', usage))
        } else if (lastUser.includes('RUN_TOOL') && !body.tool_choice_none) {
          if (lastUser.includes('SLOW')) await sleep(3000)
          const args = JSON.stringify({ command: 'echo PROOF_TOOL_OUTPUT', description: 'Echo proof marker' })
          put(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + wire.length, type: 'function', function: { name: 'bash', arguments: '' } }] }, null))
          put(chunk({ tool_calls: [{ index: 0, function: { arguments: args } }] }, null))
          put(chunk({}, 'tool_calls', usage))
        } else {
          put(chunk({ role: 'assistant', content: 'PLAIN_REPLY' }, null))
          put(chunk({}, 'stop', usage))
        }
        put('data: [DONE]\n\n')
        c.close()
      },
    })
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
  },
})
servers.push(provider)

// ── isolated registry + fleet stub (lists the peer; NOT the producer) ──────────
writeFileSync(join(rootDir, 'peers-profiles.json'), JSON.stringify({ version: 1, peers: [
  { personality, cwd, default_runtime: 'opencode', runtimes: ['opencode'], intelligence: 'artificial' },
  { personality: 'proof-owner', cwd: ownerDir, default_runtime: 'web', runtimes: ['web'], intelligence: 'natural' },
] }))
writeFileSync(join(ownerDir, '.iapeer/peer-profile.json'), JSON.stringify({ personality: 'proof-owner', default_runtime: 'web', runtimes: ['web'], intelligence: 'natural' }))
const fleet = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const u = new URL(req.url)
    if (u.pathname === '/fleet/v1/snapshot') {
      const st = existsSync(paths.state) ? JSON.parse(readFileSync(paths.state, 'utf8')) : null
      return Response.json({ api: 1, version: 'proof-stub', ts: new Date().toISOString(), host: { version: 'proof-stub' }, peers: [{
        personality, description: 'OpenCode proof peer (isolated)', intelligence: 'artificial', default_runtime: 'opencode', cwd,
        runtimes: [{ runtime: 'opencode', status: st && st.status !== 'stopped' ? 'live' : 'asleep', private_dir: paths.dir }], // core-answered (docs/15)
        last_active_runtime: 'opencode', last_active_ms: st?.lastActivityMs ?? 0,
      }] })
    }
    if (u.pathname === '/fleet/v1/events') {
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(': proof-stub\n\n')) } }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return new Response('not found', { status: 404 })
  },
})
servers.push(fleet)
mkdirSync(join(rootDir, 'state', 'iapeer'), { recursive: true })
writeFileSync(join(rootDir, 'state', 'iapeer', 'router.json'), JSON.stringify({ tcp: `http://127.0.0.1:${fleet.port}`, fleet: 1, version: 'proof-stub' }))

// ── native OpenCode with the core plugin, exactly as the core composes it ──────
mkdirSync(paths.dir, { recursive: true, mode: 0o700 })
writeFileSync(paths.config, JSON.stringify({
  model: 'synthetic/synthetic', small_model: 'synthetic/synthetic', enabled_providers: ['synthetic'],
  provider: { synthetic: { npm: '@ai-sdk/openai-compatible', name: 'Synthetic', options: { baseURL: provider.url.toString() + 'v1', apiKey: 'not-a-secret' }, models: { synthetic: { name: 'Synthetic', tool_call: true, limit: { context: 100000, output: 1000 } } } } },
}))
writeOpencodePlugin(personality, OPENCODE_PLUGIN_SOURCE, { rootDir })
let launchN = 0
function launchOpencode(session?: string): ChildProcess {
  launchN++
  const config = composeOpencodeConfig({ personality, doctrine: 'PROOF_DOCTRINE', daemonUrl: 'http://127.0.0.1:9/mcp' }, { rootDir })
  const env: Record<string, string> = {
    HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin',
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
    PEER_IDENTITY: identity, PEER_PERSONALITY: personality, PEER_RUNTIME: 'opencode',
    IAPEER_OPENCODE_DIR: paths.dir, IAPEER_OPENCODE_LAUNCH_ID: `proof-${launchN}`,
    ...(session ? { IAPEER_OPENCODE_SESSION: session } : {}),
  }
  const port = 20000 + Math.floor(Math.random() * 20000)
  const p = spawn(bin!, ['serve', '--hostname', '127.0.0.1', '--port', String(port), '--print-logs'], { cwd, env, stdio: ['ignore', 'ignore', 'ignore'] })
  children.push(p)
  void (async () => { // `serve` loads the directory instance (and plugins) on first request
    for (let i = 0; i < 300 && p.exitCode === null; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/config?directory=${encodeURIComponent(cwd)}`)).ok) return } catch {}
      await sleep(200)
    }
  })()
  return p
}
async function stopChild(p: ChildProcess) {
  if (p.exitCode !== null || p.signalCode !== null) return
  p.kill('SIGTERM')
  const done = new Promise<void>(r => p.once('close', () => r()))
  await Promise.race([done, sleep(5000)])
  if (p.exitCode === null && p.signalCode === null) { p.kill('SIGKILL'); await done }
}
const readEvents = () => existsSync(paths.events) ? readFileSync(paths.events, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const readState = () => existsSync(paths.state) ? JSON.parse(readFileSync(paths.state, 'utf8')) : null
const sock = join(paths.dir, 'control.sock')

// ── the console under test (this checkout's source) ───────────────────────────
const consolePort = await freePort()
const consoleEnv: Record<string, string> = {
  PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: tmp,
  IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: rootDir,
  WEB_RUNTIME_IAPEER_BIN: '/usr/bin/false', WEB_RUNTIME_IAP_BIN: '/usr/bin/false', IAP_BIN: '/usr/bin/false',
}
let consoleProc: ChildProcess | undefined
function launchConsole() {
  consoleProc = spawn(process.execPath, [join(pkg, 'src/cli.ts'), 'run', '--port', String(consolePort)], { cwd: ownerDir, env: consoleEnv, stdio: ['ignore', 'ignore', 'pipe'] })
  children.push(consoleProc)
}
const api = async (p: string) => (await fetch(`http://127.0.0.1:${consolePort}${p}`, { signal: AbortSignal.timeout(3000) })).json() as Promise<any>
const turnsNow = async (): Promise<any[]> => (await api(`/api/turns?peer=${personality}`)).turns
function envelope(from: string, body: string, ts: string): string {
  return `<iap from="${from}" runtime="claude" intelligence="artificial" ts="${ts}" topic="opencode-proof">\nReply via send_to_peer.\n<msg>${body}</msg>\n</iap>`
}

/** Live SSE subscription to the console's activity stream (what the chat renders). */
function subscribeActivity(): { events: any[]; close: () => void } {
  const events: any[] = []
  const ctl = new AbortController()
  void (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${consolePort}/api/activity?peer=${personality}`, { signal: ctl.signal })
      const reader = res.body!.getReader()
      let buf = ''
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += new TextDecoder().decode(value)
        let i: number
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const data = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('')
          if (data) try { events.push(JSON.parse(data)) } catch {}
        }
      }
    } catch {}
  })()
  return { events, close: () => ctl.abort() }
}

let code = 1
let oc: ChildProcess | undefined
try {
  launchConsole()
  await until('console meta', async () => { try { return (await api('/api/meta')).owner === 'proof-owner' } catch { return false } }, 15000)
  check('console up in sandbox (owner proof-owner, loopback)', true, { port: consolePort })

  oc = launchOpencode()
  const ready = await until('runtime.ready', () => readEvents().find(e => e.type === 'runtime.ready'), 240000)
  check('native OpenCode + core plugin: runtime.ready', ready.properties?.resumed === false, { sessionID: ready.sessionID })
  const live = subscribeActivity()
  await sleep(800)

  // Turn 1: boris asks for work (SLOW → mid-turn window); iapeer answers mid-turn.
  const d1 = await opencodeControl(sock, { op: 'deliver', text: envelope('boris', 'RUN_TOOL SLOW проверь сборку', '17:40:00') })
  check('deliver #1 acknowledged after native persist', d1.ok === true, d1)
  await until('busy', () => readState()?.status === 'busy', 10000)
  const d2 = await opencodeControl(sock, { op: 'deliver', text: envelope('iapeer', 'ABI зафиксирован, продолжай', '17:40:01') })
  check('deliver #2 (mid-turn) acknowledged', d2.ok === true, d2)
  const turn1 = await until('turn 1 recorded', async () => { const t = await turnsNow(); return t.length >= 1 && t }, 60000)
  const t1 = turn1[0]
  const tools = t1.steps.filter((s: any) => s.tool === 'bash')
  check('turn cause = the IAP envelope from boris', t1.inbound?.from === 'boris' && /проверь сборку/.test(t1.inbound?.body ?? ''), t1.inbound)
  check('real bash tool: full input and real output', tools.length >= 1 && tools.every((s: any) => /echo PROOF_TOOL_OUTPUT/.test(s.input ?? '') && /PROOF_TOOL_OUTPUT/.test(s.output ?? '')), tools)
  check('mid-turn inbound from iapeer is a step of the same turn', t1.steps.some((s: any) => s.kind === 'inbound' && s.from === 'iapeer'), t1.steps.map((s: any) => s.kind ?? s.tool))
  check('assistant final text present', t1.steps.some((s: any) => s.kind === 'text' && /TOOL_RESULT_SEEN PROOF_TOOL_OUTPUT/.test(s.text)))
  check('usage from native tokens (non-null)', typeof t1.tokens === 'number' && t1.tokens > 0, t1.tokens)
  check('runtime recorded as opencode', t1.runtime === 'opencode')
  const order = t1.steps.map((s: any) => s.at ?? 0)
  check('steps in chronological order', order.every((a: number, i: number) => i === 0 || a >= order[i - 1]), order)

  const liveTurn = live.events.filter(e => e.turnId === t1.id)
  const liveTools = liveTurn.filter(e => e.kind === 'tool')
  check('live SSE: one turn-start … turn-end, no duplicate tool events', liveTurn[0]?.kind === 'turn-start' && liveTurn.at(-1)?.kind === 'turn-end' && new Set(liveTools.map(e => e.callId)).size === liveTools.length, liveTurn.map(e => e.kind))

  // Sleep/wake: full process stop → resume same session → new turn continues history.
  await stopChild(oc)
  oc = launchOpencode(ready.sessionID)
  const ready2 = await until('runtime.ready #2', () => readEvents().find(e => e.type === 'runtime.ready' && e.launchID === 'proof-2'), 60000)
  check('resume: same native session', ready2.sessionID === ready.sessionID && ready2.properties?.resumed === true)
  await sleep(500)
  const d3 = await opencodeControl(sock, { op: 'deliver', text: envelope('boris', 'RUN_TOOL после сна', '17:41:00') })
  check('deliver after resume acknowledged', d3.ok === true, d3)
  const all = await until('turn 2 recorded', async () => { const t = await turnsNow(); return t.length >= 2 && t }, 60000)
  const t2 = all.at(-1)
  check('post-sleep turn recorded with its own cause and real tool', t2.inbound?.body?.includes('после сна') && t2.steps.some((s: any) => s.tool === 'bash' && /PROOF_TOOL_OUTPUT/.test(s.output ?? '')), { inbound: t2.inbound, steps: t2.steps.length })
  check('no step leaked from turn 1 into turn 2', !JSON.stringify(t2.steps).includes('ABI зафиксирован'))

  // Console restart: durable turns survive, journal replay does not duplicate them.
  await stopChild(consoleProc!)
  launchConsole()
  await until('console back', async () => { try { return (await api('/api/meta')).owner === 'proof-owner' } catch { return false } }, 15000)
  await sleep(2500)
  const after = await turnsNow()
  check('console restart: same durable turns, no duplicates', after.length === all.length && after.map((t: any) => t.id).join() === all.map((t: any) => t.id).join(), { before: all.length, after: after.length })
  const sess = await api(`/api/turns?peer=${personality}&scope=sessions`)
  check('session-scoped view includes the resumed session turns', sess.turns.length === all.length, { scoped: sess.turns.length })
  live.close()
  writeFileSync(join(tmp, 'turns.json'), JSON.stringify(all, null, 2))
  code = results.every(r => r.ok) ? 0 : 1
  if (hold) {
    console.log(`HOLD console http://127.0.0.1:${consolePort}/  (peer "${personality}"; Ctrl+C to stop)  root ${tmp}`)
    // Keep serving: owner/browser can now send further control-socket deliveries via this script's REPL-less loop.
    await new Promise<void>(r => process.once('SIGINT', () => r()))
  }
} catch (e) {
  check('proof', false, e instanceof Error ? e.message : String(e))
} finally {
  for (const c of children.reverse()) await stopChild(c)
  for (const s of servers) s.stop(true)
  writeFileSync(join(tmp, 'results.json'), JSON.stringify({ results, opencodeEvents: readEvents().length }, null, 2))
  console.log(`${results.filter(r => r.ok).length}/${results.length} passed · root ${tmp}`)
  if (code === 0 && !process.argv.includes('--keep')) rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
