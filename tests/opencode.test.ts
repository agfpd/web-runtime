// OpenCode source: the consumer side of the core-owned observability ABI
// (iapeer docs/20-opencode.md). Two kinds of input:
//   • a REAL native event capture from OpenCode 1.19.3 (core mechanism probe,
//     synthetic provider), wrapped into ABI lines exactly as the core plugin's
//     journal() does — schema/seq/time/identity/launchID/sessionID/type/properties;
//   • hand-built lines that follow the v1.19.3 part schema for tool/permission/
//     error shapes the capture does not contain. These prove the reducer contract,
//     NOT the producer: live producer acceptance is the core's harness.

import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  ActivityEngine,
  backfillCurrentTurn,
  createRichReader,
  inboundForCurrentTurn,
  newOpencodeReducer,
  recentSessionStarts,
  runtimeBusy,
  sourcePathFor,
  transcriptPathFor,
  locatePeer,
} from '../src/activity.ts'
import { noteFleetSnapshot, opencodeJournalPath, opencodeToolLabel, readJournalTail } from '../src/opencode.ts'
import type { StoredToolStep, StoredTurn } from '../src/history.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-opencode-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const SES = 'ses_test0000000000000000000001'
let seqCounter = 0
function abi(type: string, properties: unknown, opts: { seq?: number; time?: number; session?: string | null } = {}) {
  const seq = opts.seq ?? ++seqCounter
  return {
    schema: 1,
    seq,
    time: opts.time ?? 1_800_000_000_000 + seq,
    identity: 'opencode-ocpeer',
    launchID: 'lch_test',
    sessionID: opts.session === undefined ? SES : opts.session,
    type,
    properties,
    nativeID: null,
  }
}
const line = (o: unknown) => JSON.stringify(o) + '\n'

const userMsg = (id: string) => abi('message.updated', { sessionID: SES, info: { id, role: 'user', sessionID: SES, time: { created: 1 }, agent: 'iapeer' } })
const userText = (msg: string, part: string, text: string) =>
  abi('message.part.updated', { sessionID: SES, part: { id: part, messageID: msg, sessionID: SES, type: 'text', text } })
const asstMsg = (id: string, completed?: number, tokens?: Record<string, unknown>) =>
  abi('message.updated', {
    sessionID: SES,
    info: { id, role: 'assistant', parentID: 'm_u', sessionID: SES, time: { created: 1, ...(completed ? { completed } : {}) }, ...(tokens ? { tokens } : {}) },
  })
const toolPart = (msg: string, part: string, state: Record<string, unknown>, tool = 'bash', callID = `call_${part}`) =>
  abi('message.part.updated', { sessionID: SES, part: { id: part, messageID: msg, sessionID: SES, type: 'tool', callID, tool, state } })
const textPart = (msg: string, part: string, text: string, end?: number) =>
  abi('message.part.updated', { sessionID: SES, part: { id: part, messageID: msg, sessionID: SES, type: 'text', text, time: { start: 1, ...(end ? { end } : {}) } } })

const ENVELOPE = '<iap from="boris" runtime="claude" intelligence="artificial" ts="16:03:46" topic="opencode-runtime">\nReply via send_to_peer.\n<msg>Проверь сборку</msg>\n</iap>'

// ── reducer: the real native capture ──────────────────────────────────────────

describe('OpencodeReducer — real OpenCode 1.19.3 native events', () => {
  const native = readFileSync(join(import.meta.dir, 'fixtures', 'opencode-1.19.3-native-events.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map(l => JSON.parse(l) as { id: string; type: string; properties: Record<string, any> })
  const wrapped = native.map((e, i) => ({
    schema: 1, seq: i + 1, time: 1_792_241_983_000 + i, identity: 'opencode-ocpeer', launchID: 'lch_x',
    sessionID: e.properties?.sessionID ?? null, type: e.type, properties: e.properties, nativeID: e.id,
  }))

  test('two user turns → two boundaries, each final text exactly once, usage', () => {
    const r = newOpencodeReducer()
    const out = wrapped.flatMap(l => r.reduce(l))
    expect(out.filter(e => e.kind === 'boundary')).toHaveLength(2) // USER_ONE, USER_TWO (no envelope)
    const texts = out.filter(e => e.kind === 'text') as { text: string }[]
    // streamed (empty start → delta → final): only the FINAL part.updated is a step
    expect(texts.map(t => t.text)).toEqual(['SYNTHETIC_OK', 'SYNTHETIC_OK'])
    expect(out.find(e => e.kind === 'tokens')).toMatchObject({ tokens: 10 })
    expect(r.hasOpenWork()).toBe(false) // both assistant messages completed
  })

  test('dedup by seq: re-reading the same journal emits nothing', () => {
    const r = newOpencodeReducer()
    wrapped.forEach(l => r.reduce(l))
    expect(wrapped.flatMap(l => r.reduce(l))).toEqual([])
  })
})

// ── reducer: contract shapes from the v1.19.3 schema ─────────────────────────

describe('OpencodeReducer — tool / text / permission / error shapes', () => {
  test('framed continuation is a boundary without inbound attribution in live, backfill, or cause', () => {
    const header = '[iapeer continuation v1 id=69130dce-3d85-4fc7-a044-013f788b11da]'
    const note = header + '\nContinue the work; this is a quotation:\n' + ENVELOPE
    const next = ENVELOPE.replace('Проверь сборку', 'Review this example:\n' + header)
    const old = 'Earlier reply'
    const text = 'Substantive reply'
    const journal = join(tmp, 'continuation.jsonl')
    const rows = [
      userMsg('orig'),
      userText('orig', 'p_orig', ENVELOPE),
      asstMsg('a_orig', 3),
      textPart('a_orig', 'p_a_orig', old, 3),
      userMsg('fresh'),
      userText('fresh', 'p_fresh', note),
      asstMsg('a_fresh', 4),
      textPart('a_fresh', 'p_a_fresh', text, 4),
    ].map(line).join('')
    writeFileSync(journal, rows)
    const reader = createRichReader(journal, 'opencode', false)!
    const live = reader.poll()
    expect(live.filter(e => e.kind === 'inbound-step')).toHaveLength(1)
    expect(live.filter(e => e.kind === 'boundary')).toHaveLength(1)
    expect(backfillCurrentTurn(journal, 'opencode')).toMatchObject([{ kind: 'text', text }])
    expect(inboundForCurrentTurn(journal, 'opencode')).toBeUndefined()
    expect(inboundForCurrentTurn(journal, 'opencode', 1_800_000_000_000 + seqCounter - 2)).toBeUndefined()

    appendFileSync(journal, [userMsg('next'), userText('next', 'p_next', next)].map(line).join(''))
    expect(reader.poll()).toMatchObject([{ kind: 'inbound-step', from: 'boris', body: 'Review this example:\n' + header }])
    expect(inboundForCurrentTurn(journal, 'opencode')).toMatchObject({ from: 'boris' })
  })

  test('IAP envelope on a user text part is an inbound boundary with verbatim fields', () => {
    const r = newOpencodeReducer()
    r.reduce(userMsg('m_u'))
    const [e] = r.reduce(userText('m_u', 'p_u', ENVELOPE)) as any[]
    expect(e).toMatchObject({ kind: 'inbound-step', boundary: true, from: 'boris', fromRuntime: 'claude', topic: 'opencode-runtime', body: 'Проверь сборку', sentAt: '16:03:46' })
  })

  test('compaction summary is a folded compact step, never the agent reply (Claude parity)', () => {
    const r = newOpencodeReducer()
    r.reduce(abi('message.updated', { sessionID: SES, info: { id: 'm_c', role: 'assistant', mode: 'compaction', agent: 'compaction', summary: true, parentID: 'm_u', sessionID: SES, time: { created: 1 } } }))
    const out = r.reduce(textPart('m_c', 'p_c', '## Objective\n- summary', 7)) as any[]
    expect(out.map(e => e.kind)).toEqual(['tool', 'tool-result'])
    expect(out[0]).toMatchObject({ tool: 'compact', label: 'context compacted' })
    expect(out[1].output).toContain('## Objective')
    expect(out.some(e => e.kind === 'text')).toBe(false)
    expect(r.reduce(abi('session.compacted', { sessionID: SES }))).toEqual([]) // no double step
    // compacted without a seen summary part still leaves a trace
    const r2 = newOpencodeReducer()
    expect((r2.reduce(abi('session.compacted', { sessionID: SES })) as any[])[0]).toMatchObject({ kind: 'tool', tool: 'compact' })
  })

  test('user part BEFORE its message.updated is held until the role is known', () => {
    const r = newOpencodeReducer()
    expect(r.reduce(userText('m_u', 'p_u', ENVELOPE))).toEqual([])
    const out = r.reduce(userMsg('m_u'))
    expect(out).toHaveLength(1)
    expect(out[0]!.kind).toBe('inbound-step')
  })

  test('tool part upserts: pending → running → completed → repeated snapshot = one tool + one result', () => {
    const r = newOpencodeReducer()
    r.reduce(asstMsg('m_a'))
    expect(r.reduce(toolPart('m_a', 'p_t', { status: 'pending', input: {}, raw: '{"comm' }))).toEqual([])
    expect(r.hasOpenWork()).toBe(true)
    const started = r.reduce(toolPart('m_a', 'p_t', { status: 'running', input: { command: 'bun test', description: 'Run tests' }, time: { start: 5 } })) as any[]
    expect(started).toEqual([{ kind: 'tool', at: 5, callId: 'call_p_t', tool: 'bash', label: 'Run tests', input: JSON.stringify({ command: 'bun test', description: 'Run tests' }, null, 1) }])
    const done = toolPart('m_a', 'p_t', { status: 'completed', input: { command: 'bun test' }, output: '263 pass', title: 'bun test', metadata: {}, time: { start: 5, end: 9 } })
    const res = r.reduce(done) as any[]
    expect(res).toHaveLength(1)
    expect(res[0]).toMatchObject({ kind: 'tool-result', callId: 'call_p_t', output: '263 pass' })
    expect(res[0].isError).toBeUndefined()
    // bootstrap snapshot repeats the same part id under a NEW seq — upsert, no re-emit
    expect(r.reduce({ ...done, seq: done.seq + 1000 })).toEqual([])
  })

  test('tool first seen already completed emits start AND result; error state is isError', () => {
    const r = newOpencodeReducer()
    r.reduce(asstMsg('m_a'))
    const out = r.reduce(toolPart('m_a', 'p_e', { status: 'error', input: { filePath: '/x/a.ts' }, error: 'ENOENT', time: { start: 1, end: 2 } }, 'read')) as any[]
    expect(out.map(e => e.kind)).toEqual(['tool', 'tool-result'])
    expect(out[0]).toMatchObject({ tool: 'read', label: 'a.ts' })
    expect(out[1]).toMatchObject({ isError: true, output: 'ENOENT' })
  })

  test('assistant text is a step only once finalized; reasoning → thinking', () => {
    const r = newOpencodeReducer()
    r.reduce(asstMsg('m_a'))
    expect(r.reduce(textPart('m_a', 'p_x', 'Гото'))).toEqual([])
    expect(r.reduce(textPart('m_a', 'p_x', 'Готово.', 10))).toEqual([{ kind: 'text', at: expect.any(Number), text: 'Готово.' }])
    const reasoning = abi('message.part.updated', { sessionID: SES, part: { id: 'p_r', messageID: 'm_a', sessionID: SES, type: 'reasoning', text: 'abc', time: { start: 1, end: 2 } } })
    expect(r.reduce(reasoning)).toEqual([{ kind: 'thinking', at: expect.any(Number), chars: 3 }])
  })

  test('open assistant message holds work until time.completed; runtime.stopped clears it', () => {
    const r = newOpencodeReducer()
    r.reduce(asstMsg('m_a'))
    expect(r.hasOpenWork()).toBe(true)
    r.reduce(asstMsg('m_a', 99, { input: 100, output: 5, reasoning: 0, cache: { read: 20, write: 3 } }))
    expect(r.hasOpenWork()).toBe(false)
    r.reduce(asstMsg('m_b'))
    r.reduce(abi('runtime.stopped', { reason: 'dispose' }))
    expect(r.hasOpenWork()).toBe(false)
  })

  test('permission asked/replied is one step; reject is an error result', () => {
    const r = newOpencodeReducer()
    const asked = r.reduce(abi('permission.asked', { id: 'per_1', sessionID: SES, permission: 'bash', patterns: ['rm -rf build'], metadata: {}, always: [] })) as any[]
    expect(asked).toEqual([{ kind: 'tool', at: expect.any(Number), callId: 'permission:per_1', tool: 'permission', label: 'bash', input: 'rm -rf build' }])
    const replied = r.reduce(abi('permission.replied', { sessionID: SES, requestID: 'per_1', reply: 'reject' })) as any[]
    expect(replied[0]).toMatchObject({ kind: 'tool-result', callId: 'permission:per_1', output: 'reject', isError: true })
  })

  test('session.error is a visible failed step, rendered once', () => {
    const r = newOpencodeReducer()
    const err = { name: 'ProviderAuthError', data: { message: 'bad key' } }
    const out = r.reduce(abi('session.error', { sessionID: SES, error: err })) as any[]
    expect(out.map(e => e.kind)).toEqual(['tool', 'tool-result'])
    expect(out[0]).toMatchObject({ tool: 'session.error', label: 'ProviderAuthError' })
    expect(out[1]).toMatchObject({ isError: true, output: 'bad key' })
    expect(r.reduce(abi('session.error', { sessionID: SES, error: err }))).toEqual([])
  })

  test('abort: one «interrupted» step (not an error), even when message.updated AND session.error carry it', () => {
    const r = newOpencodeReducer()
    const err = { name: 'MessageAbortedError', data: { message: 'Aborted' } }
    const a = r.reduce(abi('session.error', { sessionID: SES, error: err })) as any[]
    expect(a[0]).toMatchObject({ tool: 'interrupt', label: 'interrupted' })
    expect(a[1].isError).toBeUndefined()
    const b = r.reduce(abi('message.updated', { sessionID: SES, info: { id: 'm_x', role: 'assistant', sessionID: SES, time: { created: 1, completed: 2 }, error: err } }))
    expect(b).toEqual([]) // same failure, same turn → rendered once
    // a new user message opens a new turn: the same abort may show again
    r.reduce(userMsg('m_u2'))
    r.reduce(userText('m_u2', 'p_u2', 'next'))
    expect((r.reduce(abi('session.error', { sessionID: SES, error: err })) as any[])[0]).toMatchObject({ tool: 'interrupt' })
  })

  test('foreign schema lines are ignored, not guessed at', () => {
    const r = newOpencodeReducer()
    expect(r.reduce({ ...userMsg('m_u'), schema: 2 })).toEqual([])
  })

  test('labels for native tool names', () => {
    expect(opencodeToolLabel('bash', { command: 'git status --short' })).toBe('git')
    expect(opencodeToolLabel('edit', { filePath: '/a/b/c.ts' })).toBe('c.ts')
    expect(opencodeToolLabel('iapeer_send_to_peer', { personality: 'boris', message: 'x' })).toBe('boris')
    expect(opencodeToolLabel('glob', { pattern: '**/*.ts' })).toBe('**/*.ts')
  })
})

// ── sandboxed peer: discovery, busy, backfill, cause, sessions, engine ────────

const root = join(tmp, '.iapeer')
const home = join(tmp, 'home')
const ocDir = join(root, 'state', 'opencode', 'ocpeer')
const journal = join(ocDir, 'events.jsonl')
const statePath = join(ocDir, 'state.json')
const env = {
  ...process.env,
  IAPEER_ROOT: root,
  HOME: home,
  IAPEER_TEST_SANDBOX: '1',
  WEB_RUNTIME_IAPEER_BIN: '/usr/bin/false', // never ask the real daemon
} as NodeJS.ProcessEnv

function writeState(status: string, extra: Record<string, unknown> = {}) {
  writeFileSync(statePath, JSON.stringify({ schema: 1, identity: 'opencode-ocpeer', cwd: '/w', sessionID: SES, launchID: 'lch_test', startedAt: 1, lastEventSeq: seqCounter, lastActivityMs: Date.now(), status, ...extra }))
}

function setupPeer() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(ocDir, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(root, 'peers-profiles.json'), JSON.stringify({ version: 1, peers: [
    { personality: 'ocpeer', cwd: join(tmp, 'work'), default_runtime: 'opencode', runtimes: ['opencode'] },
    { personality: 'ocmixed', cwd: join(tmp, 'work'), default_runtime: 'claude', runtimes: ['claude', 'mystery'] },
  ] }))
  writeFileSync(journal, '')
  writeState('idle')
  noteFleetSnapshot(fleetWith(ocDir))
}

function fleetWith(dir?: string) {
  return { peers: [
    { personality: 'ocpeer', runtimes: [{ runtime: 'opencode', status: 'live', ...(dir ? { private_dir: dir } : {}) }] },
    { personality: 'ocmixed', runtimes: [{ runtime: 'claude', status: 'live', private_dir: '/should/not/count' }] },
  ] }
}

describe('discovery and state — explicit dispatch, no Claude fallback', () => {
  test('private dir is answered by the core (fleet private_dir), never derived', () => {
    setupPeer()
    expect(opencodeJournalPath('ocpeer')).toBe(journal)
    // the dir exists on disk, but the core stops answering it → not observed
    noteFleetSnapshot(fleetWith(undefined))
    expect(opencodeJournalPath('ocpeer')).toBeNull()
    expect(sourcePathFor(locatePeer('ocpeer', env)!, 'opencode', env)).toBeNull()
    writeState('busy')
    expect(runtimeBusy('ocpeer', 'opencode', env)).toBe(false)
    expect(opencodeJournalPath('ocmixed')).toBeNull() // non-opencode private_dir ignored
    // a garbage body does not wipe the last answer; a relative path is not trusted
    noteFleetSnapshot(fleetWith(ocDir))
    expect(noteFleetSnapshot({ error: 'daemon away' })).toBe(false)
    expect(opencodeJournalPath('ocpeer')).toBe(journal)
    noteFleetSnapshot(fleetWith('relative/dir'))
    expect(opencodeJournalPath('ocpeer')).toBeNull()
  })

  test('unknown runtime has no transcript; opencode resolves to the core journal', () => {
    setupPeer()
    // a Claude transcript exists for the SAME cwd — an unknown runtime must not read it
    const slug = join(tmp, 'work').replace(/[^a-zA-Z0-9]/g, '-')
    mkdirSync(join(home, '.claude', 'projects', slug), { recursive: true })
    writeFileSync(join(home, '.claude', 'projects', slug, 's.jsonl'), '{}\n')
    expect(transcriptPathFor(join(tmp, 'work'), 'mystery', env)).toBeNull()
    expect(transcriptPathFor(join(tmp, 'work'), 'claude', env)).not.toBeNull()
    expect(createRichReader(join(home, '.claude', 'projects', slug, 's.jsonl'), 'mystery')).toBeNull()
    expect(sourcePathFor(locatePeer('ocpeer', env)!, 'opencode', env)).toBe(journal)
  })

  test('busy comes from state.status, not the pane-log', () => {
    setupPeer()
    // fresh pane-log would say "busy" for claude/codex — must not matter here
    mkdirSync(join(root, 'logs', 'lifecycle'), { recursive: true })
    writeFileSync(join(root, 'logs', 'lifecycle', 'opencode-ocpeer.log'), 'repaint\n')
    expect(runtimeBusy('ocpeer', 'opencode', env)).toBe(false)
    writeState('busy')
    expect(runtimeBusy('ocpeer', 'opencode', env)).toBe(true)
    writeState('approval')
    expect(runtimeBusy('ocpeer', 'opencode', env)).toBe(true)
    for (const s of ['starting', 'error', 'stopped']) {
      writeState(s)
      expect(runtimeBusy('ocpeer', 'opencode', env)).toBe(false)
    }
    writeFileSync(statePath, JSON.stringify({ schema: 2, status: 'busy' }))
    expect(runtimeBusy('ocpeer', 'opencode', env)).toBe(false) // foreign producer
  })

  test('idle with in-flight native work stays busy only within the grace window', () => {
    setupPeer()
    writeState('idle')
    expect(runtimeBusy('ocpeer', 'opencode', env, () => true)).toBe(true)
    writeState('idle', { lastActivityMs: Date.now() - 60_000 })
    expect(runtimeBusy('ocpeer', 'opencode', env, () => true)).toBe(false)
  })
})

describe('journal scans: backfill, cause, sessions', () => {
  test('backfill returns only the current turn; cause honors the trust floor', () => {
    setupPeer()
    const first = [userMsg('m1'), userText('m1', 'p1', ENVELOPE.replace('Проверь сборку', 'старый ход')), asstMsg('m2', 5), textPart('m2', 'p2', 'old', 4)]
    const second = [userMsg('m3'), userText('m3', 'p3', ENVELOPE), asstMsg('m4'), toolPart('m4', 'p4', { status: 'running', input: { command: 'ls' }, time: { start: 7 } })]
    for (const l of [...first, ...second]) appendFileSync(journal, line(l))
    const back = backfillCurrentTurn(journal, 'opencode') as any[]
    expect(back.map(e => e.kind)).toEqual(['tool'])
    expect(inboundForCurrentTurn(journal, 'opencode')!.body).toBe('Проверь сборку')
    const floor = (second[1] as { time: number }).time
    expect(inboundForCurrentTurn(journal, 'opencode', floor)!.body).toBe('Проверь сборку')
    expect(inboundForCurrentTurn(journal, 'opencode', floor + 1)).toBeUndefined()
  })

  test('session windows: first line time of each native session id (fresh → new id)', () => {
    setupPeer()
    appendFileSync(journal, line(abi('runtime.ready', { resumed: false }, { time: 1000, session: 'ses_a' })))
    appendFileSync(journal, line(abi('runtime.stopped', { reason: 'dispose' }, { time: 1500, session: 'ses_a' })))
    appendFileSync(journal, line(abi('runtime.ready', { resumed: true }, { time: 1600, session: 'ses_a' }))) // resume: same session
    appendFileSync(journal, line(abi('runtime.ready', { resumed: false }, { time: 2000, session: 'ses_b' })))
    expect(recentSessionStarts('ocpeer', 2, env)).toEqual([2000, 1000])
  })
})

describe('journal rotation (core ≥ 0.4.169: events.jsonl → .1 … .4)', () => {
  const rot = (dir: string, n: number) => {
    const p = join(dir, 'events.jsonl')
    for (let g = n; g >= 1; g--) {
      try { renameSync(g === 1 ? p : `${p}.${g - 1}`, `${p}.${g}`) } catch {}
    }
  }
  const fresh = () => {
    const dir = mkdtempSync(join(tmp, 'rot-'))
    return { dir, p: join(dir, 'events.jsonl') }
  }
  const texts = (evs: any[]) => evs.filter(e => e.kind === 'text').map(e => e.text)
  const msgTurn = (m: string, t: string) => [asstMsg(m), textPart(m, `${m}_t`, t, 9), asstMsg(m, 9)]

  test('tail reader drains lines written to the old file after the last poll, then follows the new inode', () => {
    const { p } = fresh()
    writeFileSync(p, line(userMsg('u0')))
    const r = createRichReader(p, 'opencode', false)!
    r.poll()
    for (const l of msgTurn('a1', 'before-rotate')) appendFileSync(p, line(l)) // unseen tail of the old file
    rot(join(p, '..'), 4)
    for (const l of msgTurn('a2', 'after-rotate')) appendFileSync(p, line(l))
    expect(texts(r.poll())).toEqual(['before-rotate', 'after-rotate'])
    expect(r.poll()).toEqual([])
  })

  test('new live file already larger than the old offset: inode, not size, detects the rotation', () => {
    const { p } = fresh()
    writeFileSync(p, line(userMsg('u0')))
    const r = createRichReader(p, 'opencode', false)!
    r.poll()
    rot(join(p, '..'), 4)
    // the new file outgrows the old offset before the next poll
    for (let i = 0; i < 5; i++) for (const l of msgTurn(`b${i}`, `new-${i}`)) appendFileSync(p, line(l))
    expect(texts(r.poll())).toEqual(['new-0', 'new-1', 'new-2', 'new-3', 'new-4'])
  })

  test('history reads .N … .1 then the live file, in seq order, deduped by seq', () => {
    const { dir, p } = fresh()
    const a = abi('runtime.ready', { resumed: false }, { time: 1000, session: 'ses_old' })
    writeFileSync(p, line(a))
    rot(dir, 4)
    const b = abi('runtime.ready', { resumed: false }, { time: 2000, session: 'ses_mid' })
    writeFileSync(p, line(b))
    rot(dir, 4)
    const c = abi('runtime.ready', { resumed: false }, { time: 3000, session: 'ses_new' })
    writeFileSync(p, line(b) + line(c)) // a racing rotation can show a line twice
    expect((readJournalTail(p, 1 << 20) as any[]).map(o => o.seq)).toEqual([a.seq, b.seq, c.seq])
    // the byte budget stops at the live file when it is enough
    expect((readJournalTail(p, line(c).length) as any[]).map(o => o.seq)).toEqual([c.seq])
  })

  test('session windows span generations', () => {
    setupPeer()
    appendFileSync(journal, line(abi('runtime.ready', { resumed: false }, { time: 1000, session: 'ses_a' })))
    rot(join(journal, '..'), 4)
    appendFileSync(journal, line(abi('runtime.ready', { resumed: false }, { time: 2000, session: 'ses_b' })))
    expect(recentSessionStarts('ocpeer', 2, env)).toEqual([2000, 1000])
  })
})

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

describe('ActivityEngine on an OpenCode peer', () => {
  test('full turn: cause, mid-turn inbound, tools with results, text, usage — once each; idle ends it', async () => {
    setupPeer()
    // history before the console watched: must not leak into the live turn
    for (const l of [userMsg('m0'), userText('m0', 'p0', 'старое'), asstMsg('m00', 3), textPart('m00', 'p00', 'старый ответ', 2)]) appendFileSync(journal, line(l))
    const recorded: StoredTurn[] = []
    const live: any[] = []
    const engine = new ActivityEngine({ env, listPeers: () => ['ocpeer'], lastMessageId: () => 7, onTurnComplete: t => recorded.push(t) })
    try {
      const unsub = engine.subscribe('ocpeer', e => live.push(e))
      await sleep(600)
      const now = Date.now()
      const t = (d: number) => ({ time: now + d })
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'mu', role: 'user', sessionID: SES, time: { created: now } } }, t(0))))
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'pu', messageID: 'mu', sessionID: SES, type: 'text', text: ENVELOPE } }, t(1))))
      writeState('busy')
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'ma', role: 'assistant', parentID: 'mu', sessionID: SES, time: { created: now } } }, t(2))))
      const run = { status: 'running', input: { command: 'bun test', description: 'Run tests' }, time: { start: now + 3 } }
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'pt', messageID: 'ma', sessionID: SES, type: 'tool', callID: 'c1', tool: 'bash', state: run } }, t(3))))
      await sleep(700)
      // mid-turn: another peer answers while this one works (injected as a user message)
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'mu2', role: 'user', sessionID: SES, time: { created: now + 4 } } }, t(4))))
      const mid = ENVELOPE.replace('from="boris"', 'from="iapeer"').replace('Проверь сборку', 'ABI готов')
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'pu2', messageID: 'mu2', sessionID: SES, type: 'text', text: mid } }, t(5))))
      // owner typed straight into the attached TUI: a boundary without an envelope
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'mu3', role: 'user', sessionID: SES, time: { created: now + 5 } } }, t(5))))
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'pu3', messageID: 'mu3', sessionID: SES, type: 'text', text: 'посмотри ещё лог' } }, t(5))))
      const done = { status: 'completed', input: run.input, output: '263 pass', title: 'bun test', metadata: {}, time: { start: now + 3, end: now + 6 } }
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'pt', messageID: 'ma', sessionID: SES, type: 'tool', callID: 'c1', tool: 'bash', state: done } }, t(6))))
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'px', messageID: 'ma', sessionID: SES, type: 'text', text: 'Готово.', time: { start: now + 7, end: now + 8 } } }, t(8))))
      // native idle arrives BEFORE the assistant message completes — the turn must hold
      writeState('idle')
      await sleep(700)
      expect(recorded).toHaveLength(0)
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'ma', role: 'assistant', parentID: 'mu', sessionID: SES, time: { created: now, completed: now + 9 }, tokens: { input: 1200, output: 40, reasoning: 0, cache: { read: 300, write: 0 } } } }, t(9))))
      await sleep(1300)
      unsub()

      expect(recorded).toHaveLength(1)
      const turn = recorded[0]!
      expect(turn.runtime).toBe('opencode')
      expect(turn.afterId).toBe(7)
      expect(turn.inbound).toMatchObject({ from: 'boris', body: 'Проверь сборку' })
      expect(turn.tokens).toBe(1500)
      const kinds = turn.steps.map(s => ('kind' in s && s.kind) || 'tool')
      expect(kinds).toEqual(['tool', 'inbound', 'text'])
      expect((turn.steps[0] as StoredToolStep)).toMatchObject({ tool: 'bash', label: 'Run tests', output: '263 pass' })
      expect(turn.steps[1]).toMatchObject({ from: 'iapeer', body: 'ABI готов' })
      expect(JSON.stringify(turn.steps)).not.toContain('старый')
      // live stream: one turn, no duplicate steps, never a 'boundary' event
      expect(new Set(live.map(e => e.turnId)).size).toBe(1)
      expect(live.filter(e => e.kind === 'tool')).toHaveLength(1)
      expect(live.filter(e => e.kind === 'tool-result')).toHaveLength(1)
      expect(live.filter(e => e.kind === 'inbound')).toHaveLength(1)
      expect(live.some(e => e.kind === 'boundary')).toBe(false)
      expect(live.at(-1).kind).toBe('turn-end')
    } finally {
      engine.stop()
    }
  })

  test('console attached mid-turn: backfill shows the work so far, no duplicates later', async () => {
    setupPeer()
    const now = Date.now()
    for (const l of [
      abi('message.updated', { sessionID: SES, info: { id: 'mu', role: 'user', sessionID: SES, time: { created: now } } }, { time: now }),
      abi('message.part.updated', { sessionID: SES, part: { id: 'pu', messageID: 'mu', sessionID: SES, type: 'text', text: ENVELOPE } }, { time: now + 1 }),
      abi('message.updated', { sessionID: SES, info: { id: 'ma', role: 'assistant', parentID: 'mu', sessionID: SES, time: { created: now } } }, { time: now + 2 }),
      abi('message.part.updated', { sessionID: SES, part: { id: 'pt', messageID: 'ma', sessionID: SES, type: 'tool', callID: 'c1', tool: 'read', state: { status: 'running', input: { filePath: '/x/plan.md' }, time: { start: now + 3 } } } }, { time: now + 3 }),
    ]) appendFileSync(journal, line(l))
    writeState('busy')
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({ env, listPeers: () => ['ocpeer'], onTurnComplete: t => recorded.push(t) })
    try {
      const unsub = engine.subscribe('ocpeer', () => {})
      await sleep(700)
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'pt', messageID: 'ma', sessionID: SES, type: 'tool', callID: 'c1', tool: 'read', state: { status: 'completed', input: { filePath: '/x/plan.md' }, output: '# План', title: 'plan.md', metadata: {}, time: { start: now + 3, end: now + 5 } } } }, { time: now + 5 })))
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'ma', role: 'assistant', parentID: 'mu', sessionID: SES, time: { created: now, completed: now + 6 } } }, { time: now + 6 })))
      writeState('idle')
      await sleep(1300)
      unsub()
      expect(recorded).toHaveLength(1)
      expect(recorded[0]!.steps).toHaveLength(1)
      expect(recorded[0]!.steps[0]).toMatchObject({ tool: 'read', label: 'plan.md', output: '# План' })
    } finally {
      engine.stop()
    }
  })
})

describe('endpoint selection — delivered_to.runtime is authoritative', () => {
  test('parse the core send verdict (delivered / queued)', async () => {
    const { parseDeliveredRuntime } = await import('../src/iapSend.ts')
    expect(parseDeliveredRuntime('delivered to ocpeer (opencode)\n')).toBe('opencode')
    expect(parseDeliveredRuntime('queued for boris (claude), depth 2 — the daemon tick drains it\n')).toBe('claude')
    expect(parseDeliveredRuntime('ok\n')).toBeUndefined()
  })

  test('two-runtime peer: a console delivery to opencode makes the engine watch the opencode journal', async () => {
    setupPeer()
    writeFileSync(join(root, 'peers-profiles.json'), JSON.stringify({ version: 1, peers: [
      { personality: 'ocpeer', cwd: join(tmp, 'work'), default_runtime: 'claude', runtimes: ['claude', 'opencode'] },
    ] }))
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({ env, listPeers: () => ['ocpeer'], onTurnComplete: t => recorded.push(t) })
    try {
      const unsub = engine.subscribe('ocpeer', () => {})
      engine.noteDelivery('ocpeer', 'opencode')
      await sleep(600)
      const now = Date.now()
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'ma', role: 'assistant', parentID: 'mu', sessionID: SES, time: { created: now } } }, { time: now })))
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'pt', messageID: 'ma', sessionID: SES, type: 'tool', callID: 'c1', tool: 'glob', state: { status: 'completed', input: { pattern: '*.md' }, output: 'a.md', title: 'glob', metadata: {}, time: { start: now, end: now + 1 } } } }, { time: now + 1 })))
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'ma', role: 'assistant', parentID: 'mu', sessionID: SES, time: { created: now, completed: now + 2 } } }, { time: now + 2 })))
      writeState('busy')
      await sleep(700)
      writeState('idle')
      await sleep(1300)
      unsub()
      expect(recorded).toHaveLength(1)
      expect(recorded[0]!.runtime).toBe('opencode')
      expect(recorded[0]!.steps[0]).toMatchObject({ tool: 'glob', output: 'a.md' })
    } finally {
      engine.stop()
    }
  })

  test('two endpoints awake: the WORKING one is watched even against a fresh delivery pin to the other', async () => {
    setupPeer()
    writeFileSync(join(root, 'peers-profiles.json'), JSON.stringify({ version: 1, peers: [
      { personality: 'ocpeer', cwd: join(tmp, 'work'), default_runtime: 'opencode', runtimes: ['opencode', 'claude'] },
    ] }))
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({ env, listPeers: () => ['ocpeer'], onTurnComplete: t => recorded.push(t) })
    try {
      const unsub = engine.subscribe('ocpeer', () => {})
      engine.noteDelivery('ocpeer', 'claude') // pinned to claude, but claude does nothing
      await sleep(600)
      const now = Date.now()
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'mb', role: 'assistant', parentID: 'mu', sessionID: SES, time: { created: now } } }, { time: now })))
      appendFileSync(journal, line(abi('message.part.updated', { sessionID: SES, part: { id: 'pb', messageID: 'mb', sessionID: SES, type: 'tool', callID: 'c2', tool: 'glob', state: { status: 'completed', input: { pattern: '*.ts' }, output: 'b.ts', title: 'glob', metadata: {}, time: { start: now, end: now + 1 } } } }, { time: now + 1 })))
      appendFileSync(journal, line(abi('message.updated', { sessionID: SES, info: { id: 'mb', role: 'assistant', parentID: 'mu', sessionID: SES, time: { created: now, completed: now + 2 } } }, { time: now + 2 })))
      writeState('busy')
      await sleep(900)
      writeState('idle')
      await sleep(1300)
      unsub()
      expect(recorded).toHaveLength(1)
      expect(recorded[0]!.runtime).toBe('opencode')
      expect(recorded[0]!.steps[0]).toMatchObject({ tool: 'glob', output: 'b.ts' })
    } finally {
      engine.stop()
    }
  })
})
