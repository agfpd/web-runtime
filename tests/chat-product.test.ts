// Веха 1 «Рабочий продукт»: вложения E2E (upload → send --attachment → download по
// allowlist), слеш-команды (control → Fleet verb, /activity toggle, alias expansion)
// и границы безопасности download-endpoint'а.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageHub, fileExtension, mediaKind, startConsoleServer } from '../src/server.ts'
import { HistoryStore, TurnStore, type StoredTurn , type StoredToolStep} from '../src/history.ts'
import {
  CONTROL_COMMANDS,
  expandAlias,
  findPeerCwd,
  parseSlashCommand,
  readPeerAliases,
  activityEnabled,
  setActivityEnabled,
  settingsPath,
} from '../src/commands.ts'
import { sanitizeFilename, saveUpload, inboxDir } from '../src/uploads.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-chat-'))
const root = join(tmp, '.iapeer')
const env = { ...process.env, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1' } as NodeJS.ProcessEnv
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

// ── pure units ────────────────────────────────────────────────────────────────

describe('parseSlashCommand', () => {
  const aliases = ['/alias_new', '/alias_report']
  test('control verbs map to fleet commands (/stop → interrupt: telegram parity)', () => {
    expect(parseSlashCommand('/new', aliases)).toEqual({ kind: 'control', verb: 'new', fleet: 'new' })
    expect(parseSlashCommand('/compact', aliases)).toEqual({ kind: 'control', verb: 'compact', fleet: 'compact' })
    expect(parseSlashCommand('/stop', aliases)).toEqual({ kind: 'control', verb: 'stop', fleet: 'interrupt' })
    expect(parseSlashCommand('/wake', aliases)).toEqual({ kind: 'control', verb: 'wake', fleet: 'wake' })
  })
  test('activity forms', () => {
    expect(parseSlashCommand('/activity')).toEqual({ kind: 'activity', arg: 'status' })
    expect(parseSlashCommand('/activity on')).toEqual({ kind: 'activity', arg: 'on' })
    expect(parseSlashCommand('/activity off')).toEqual({ kind: 'activity', arg: 'off' })
    expect(parseSlashCommand('/activity what')).toBeNull()
  })
  test('aliases match with trailing args; unknown slash → null (deliver verbatim)', () => {
    expect(parseSlashCommand('/alias_new', aliases)).toEqual({ kind: 'alias', key: '/alias_new', rest: '' })
    expect(parseSlashCommand('/alias_report за неделю', aliases)).toEqual({
      kind: 'alias',
      key: '/alias_report',
      rest: 'за неделю',
    })
    expect(parseSlashCommand('/loop 5m /foo', aliases)).toBeNull()
    expect(parseSlashCommand('/new please', aliases)).toBeNull() // control verbs are BARE
    expect(parseSlashCommand('hello', aliases)).toBeNull()
  })
})

describe('expandAlias / sanitizeFilename / media helpers', () => {
  test('expandAlias appends the typed rest on its own paragraph', () => {
    expect(expandAlias('TEMPLATE', '')).toBe('TEMPLATE')
    expect(expandAlias('TEMPLATE', 'extra')).toBe('TEMPLATE\n\nextra')
  })
  test('sanitizeFilename strips separators/control/dotfiles, keeps the extension', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd')
    expect(sanitizeFilename('..\\..\\evil.exe')).toBe('evil.exe')
    expect(sanitizeFilename('.hidden')).toBe('hidden')
    expect(sanitizeFilename('отчёт квартальный.pdf')).toBe('отчёт квартальный.pdf')
    expect(sanitizeFilename('')).toBe('file')
    const long = `${'a'.repeat(200)}.tar.gz`
    const out = sanitizeFilename(long)
    expect(out.length).toBeLessThanOrEqual(80)
    expect(out.endsWith('.gz')).toBe(true)
  })
  test('fileExtension / mediaKind classify by extension', () => {
    expect(fileExtension('/x/photo.JPG')).toBe('jpg')
    expect(mediaKind('/x/photo.jpg')).toBe('image')
    expect(mediaKind('/x/voice.ogg')).toBe('audio')
    expect(mediaKind('/x/clip.mp4')).toBe('video')
    expect(mediaKind('/x/data.bin')).toBe('other')
  })
})

describe('registry alias resolution + activity settings', () => {
  test('findPeerCwd/readPeerAliases read registry → peer profile', () => {
    const peerCwd = join(tmp, 'peers', 'boris')
    mkdirSync(join(peerCwd, '.iapeer'), { recursive: true })
    mkdirSync(root, { recursive: true })
    writeFileSync(
      join(root, 'peers-profiles.json'),
      JSON.stringify({ version: 1, peers: [{ personality: 'boris', cwd: peerCwd }] }),
    )
    writeFileSync(
      join(peerCwd, '.iapeer', 'peer-profile.json'),
      JSON.stringify({
        personality: 'boris',
        default_runtime: 'claude',
        expansion: { aliases: { '/alias_new': 'Зафиксируй память и сделай self-fresh', bad_key: 'x', '/bad key': 'y' } },
      }),
    )
    expect(findPeerCwd('boris', env)).toBe(peerCwd)
    expect(findPeerCwd('nobody', env)).toBeNull()
    expect(readPeerAliases('boris', env)).toEqual({ '/alias_new': 'Зафиксируй память и сделай self-fresh' })
    expect(readPeerAliases('nobody', env)).toEqual({})
  })
  test('activity toggle: default on, off persists, on removes the override', () => {
    expect(activityEnabled('linus', env)).toBe(true)
    setActivityEnabled('linus', false, env)
    expect(activityEnabled('linus', env)).toBe(false)
    expect(existsSync(settingsPath(env))).toBe(true)
    setActivityEnabled('linus', true, env)
    expect(activityEnabled('linus', env)).toBe(true)
    expect(JSON.parse(readFileSync(settingsPath(env), 'utf8')).activity).toEqual({})
  })
})

describe('saveUpload', () => {
  test('persists into the inbox with 0600 and the sanitized original name', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'фото отчёт.png', { type: 'image/png' })
    const saved = await saveUpload(file, env)
    expect(saved.bytes).toBe(3)
    expect(saved.name).toBe('фото отчёт.png')
    expect(saved.path.startsWith(inboxDir(env))).toBe(true)
    expect(existsSync(saved.path)).toBe(true)
  })
})

// ── HTTP surface (stubbed injectables) ────────────────────────────────────────

const sent: Array<{ target: string; message: string; topic?: string; attachments?: string[] }> = []
const controlled: Array<{ peer: string; fleet: string }> = []
let controlStatus = 200
let controlBody = JSON.stringify({ command: 'x', ok: true })

const hub = new MessageHub()
const store = new HistoryStore(join(tmp, 'history.jsonl'))
hub.subscribe(m => store.append(m))
const server = startConsoleServer({
  port: 0,
  owner: 'arthur',
  hub,
  store,
  env,
  send: async (target, message, topic, attachments) => {
    sent.push({ target, message, ...(topic ? { topic } : {}), ...(attachments ? { attachments } : {}) })
    return { ok: true }
  },
  control: async (peer, fleet) => {
    controlled.push({ peer, fleet })
    return { status: controlStatus, body: controlBody }
  },
  peerAliases: (peer): Record<string, string> => (peer === 'boris' ? { '/alias_new': 'ШАБЛОН НОВОЙ СЕССИИ' } : {}),
})
const base = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

describe('POST /api/send — multipart attachments', () => {
  test('uploads land in the inbox, reach the send closure and the recorded message', async () => {
    const form = new FormData()
    form.append('peer', 'boris')
    form.append('message', 'вот файлы')
    form.append('files', new File(['hello'], 'note.txt', { type: 'text/plain' }), 'note.txt')
    form.append('files', new File([new Uint8Array([137, 80])], 'pic.png', { type: 'image/png' }), 'pic.png')
    const res = await fetch(`${base}/api/send`, { method: 'POST', body: form })
    const body = (await res.json()) as { ok: boolean; message: { id: number; attachments: string[]; attachmentNames: string[] } }
    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.message.attachments.length).toBe(2)
    expect(body.message.attachmentNames).toEqual(['note.txt', 'pic.png'])
    const delivered = sent.at(-1)!
    expect(delivered.target).toBe('boris')
    expect(delivered.attachments?.length).toBe(2)
    for (const p of delivered.attachments!) expect(existsSync(p)).toBe(true)
  })

  test('file with empty message is allowed; pure-empty send is not', async () => {
    const form = new FormData()
    form.append('peer', 'boris')
    form.append('message', '')
    form.append('files', new File(['x'], 'x.bin'), 'x.bin')
    const ok = await fetch(`${base}/api/send`, { method: 'POST', body: form })
    expect(ok.status).toBe(200)
    const empty = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: '' }),
    })
    expect(empty.status).toBe(400)
  })
})

describe('GET /api/file — allowlist download', () => {
  test('serves recorded attachments inline/with download disposition; never free paths', async () => {
    // find the message recorded by the multipart test
    const msgs = store.query({ peer: 'boris', limit: 100 }).filter(m => m.attachments?.length === 2)
    const m = msgs.at(-1)!
    const inline = await fetch(`${base}/api/file/${m.id}/1`)
    expect(inline.status).toBe(200)
    expect(inline.headers.get('content-type')).toBe('image/png')
    expect(inline.headers.get('x-content-type-options')).toBe('nosniff')
    expect(inline.headers.get('content-disposition')).toContain('inline')
    const download = await fetch(`${base}/api/file/${m.id}/0?download=1`)
    expect(download.headers.get('content-disposition')).toContain('attachment')
    expect(await download.text()).toBe('hello')
    // out-of-range index and unknown message → 404
    expect((await fetch(`${base}/api/file/${m.id}/9`)).status).toBe(404)
    expect((await fetch(`${base}/api/file/999999/0`)).status).toBe(404)
    // no free-form path parameter exists
    expect((await fetch(`${base}/api/file/../../etc/passwd`)).status).toBe(404)
  })

  test('unknown/binary extension is octet-stream + attachment (no inline execution)', async () => {
    const form = new FormData()
    form.append('peer', 'boris')
    form.append('message', '')
    form.append('files', new File(['<svg onload=alert(1)>'], 'evil.svg'), 'evil.svg')
    const res = await fetch(`${base}/api/send`, { method: 'POST', body: form })
    const body = (await res.json()) as { message: { id: number } }
    const got = await fetch(`${base}/api/file/${body.message.id}/0`)
    expect(got.headers.get('content-type')).toBe('application/octet-stream')
    expect(got.headers.get('content-disposition')).toContain('attachment')
  })
})

describe('slash commands over /api/send', () => {
  test('/stop routes to the fleet interrupt verb and records a system note', async () => {
    const res = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: '/stop' }),
    })
    const body = (await res.json()) as { ok: boolean; command: string; message: { kind?: string; text: string } }
    expect(body.ok).toBe(true)
    expect(body.command).toBe('stop')
    expect(controlled.at(-1)).toEqual({ peer: 'boris', fleet: 'interrupt' })
    expect(body.message.kind).toBe('system')
    expect(body.message.text).toContain('/stop')
    expect(sent.filter(s => s.message === '/stop').length).toBe(0) // control ≠ chat text
  })

  test('control failure surfaces the daemon error in the system note', async () => {
    controlStatus = 502
    controlBody = JSON.stringify({ command: 'new', error: 'peer offline: boris' })
    const res = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: '/new' }),
    })
    const body = (await res.json()) as { ok: boolean; message: { text: string } }
    expect(body.ok).toBe(false)
    expect(body.message.text).toContain('peer offline')
    controlStatus = 200
    controlBody = JSON.stringify({ ok: true })
  })

  test('/activity off|status|on round-trips the console setting', async () => {
    const post = (message: string) =>
      fetch(`${base}/api/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ peer: 'boris', message }),
      }).then(async r => (await r.json()) as { ok: boolean; message: { text: string } })
    const off = await post('/activity off')
    expect(off.ok).toBe(true)
    expect(activityEnabled('boris', env)).toBe(false)
    const status = await post('/activity')
    expect(status.message.text).toContain('off')
    const on = await post('/activity on')
    expect(on.ok).toBe(true)
    expect(activityEnabled('boris', env)).toBe(true)
  })

  test('alias expands server-side and is delivered as a normal message', async () => {
    const res = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: '/alias_new и ещё вот это' }),
    })
    expect(res.status).toBe(200)
    const delivered = sent.at(-1)!
    expect(delivered.message).toBe('ШАБЛОН НОВОЙ СЕССИИ\n\nи ещё вот это')
  })

  test('unknown slash goes to the peer verbatim (agent-side slash surfaces)', async () => {
    await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: '/loop 5m /check' }),
    })
    expect(sent.at(-1)!.message).toBe('/loop 5m /check')
  })
})

describe('peer command surfaces', () => {
  test('GET /api/peer/<p>/commands lists the menu + aliases + activity state', async () => {
    const res = await fetch(`${base}/api/peer/boris/commands`)
    const body = (await res.json()) as {
      control: Array<{ name: string }>
      aliases: Array<{ name: string; preview: string; revision: string }>
      activity: boolean
    }
    expect(res.status).toBe(200)
    expect(body.control.map(c => c.name)).toEqual(['/new', '/compact', '/stop', '/wake', '/activity'])
    expect(body.aliases).toEqual([{ name: '/alias_new', preview: 'ШАБЛОН НОВОЙ СЕССИИ', revision: expect.stringMatching(/^[a-f0-9]{64}$/) }])
    expect(typeof body.activity).toBe('boolean')
  })

  test('POST /api/peer/<p>/command validates and maps the verb', async () => {
    const bad = await fetch(`${base}/api/peer/boris/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'destroy' }),
    })
    expect(bad.status).toBe(400)
    const ok = await fetch(`${base}/api/peer/boris/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: '/stop' }),
    })
    expect(ok.status).toBe(200)
    expect(controlled.at(-1)).toEqual({ peer: 'boris', fleet: 'interrupt' })
  })
})

describe('GET /api/stream — reconnect replay (правка «live виснет»)', () => {
  test('?after=<id> replays missed messages with SSE ids, then goes live', async () => {
    const all = store.query({ limit: 1000 })
    expect(all.length).toBeGreaterThan(2)
    const anchor = all[all.length - 3].id // pretend we missed the last two
    const res = await fetch(`${base}/api/stream?after=${anchor}`)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && !buf.includes(`id: ${all[all.length - 1].id}\n`)) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>(r => setTimeout(() => r({ done: true, value: undefined }), 300)),
      ])
      if (chunk.value) buf += decoder.decode(chunk.value)
      if (chunk.done) break
    }
    await reader.cancel()
    // replay carries every missed id (and none at/before the anchor)
    for (const m of all.filter(x => x.id > anchor)) expect(buf).toContain(`id: ${m.id}\n`)
    expect(buf).not.toContain(`id: ${anchor}\n`)
    expect(buf.split('event: message').length - 1).toBeGreaterThanOrEqual(2)
  })
})

describe('GET /api/messages?scope=sessions — дефолтный вид чата (правка владельца)', () => {
  test('отдаёт последнюю + предпоследнюю сессию, старше — не показывает; стор цел', async () => {
    const store2 = new HistoryStore(join(tmp, 'sessions.jsonl'))
    const hub2 = new MessageHub()
    hub2.subscribe(m => store2.append(m))
    const t = (h: number) => new Date(Date.UTC(2026, 6, 15, h, 0, 0)).toISOString()
    // 3 сессии: 09:00 (старая), 12:00 (предпоследняя), 15:00 (последняя)
    for (const [ts, text] of [[t(8), 'до всех сессий'], [t(9), 'старая сессия'], [t(12), 'предпоследняя'], [t(15), 'последняя']] as const) {
      hub2.record({ ts, dir: 'in', peer: 'boris', text })
    }
    const srv = startConsoleServer({
      port: 0,
      owner: 'arthur',
      hub: hub2,
      store: store2,
      env,
      send: async () => ({ ok: true }),
      sessionStarts: () => [Date.parse(t(15)), Date.parse(t(12))], // новейшая первой
    })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/messages?peer=boris&scope=sessions`)
      const body = (await res.json()) as {
        messages: Array<{ text: string }>
        sessionStarts: number[]
        cutoff: number
        hasOlder: boolean
      }
      expect(body.messages.map(m => m.text)).toEqual(['предпоследняя', 'последняя'])
      expect(body.hasOlder).toBe(true) // старое есть → кнопка догрузки живёт
      expect(body.cutoff).toBe(Date.parse(t(12)))
      // durable-стор НЕ тронут: старое доступно через before-курсор
      const all = store2.query({ peer: 'boris', limit: 100 })
      expect(all.length).toBe(4)
    } finally {
      srv.stop(true)
    }
  })

  test('пир без транскриптов (владелец, системные) — границы нет, отдаём всё', async () => {
    const store3 = new HistoryStore(join(tmp, 'nosession.jsonl'))
    const hub3 = new MessageHub()
    hub3.subscribe(m => store3.append(m))
    hub3.record({ ts: new Date().toISOString(), dir: 'in', peer: 'timer', text: 'тик' })
    const srv = startConsoleServer({
      port: 0,
      owner: 'arthur',
      hub: hub3,
      store: store3,
      env,
      send: async () => ({ ok: true }),
      sessionStarts: () => [], // транскриптов нет
    })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/messages?peer=timer&scope=sessions`)
      const body = (await res.json()) as { messages: unknown[]; cutoff: number | null; hasOlder: boolean }
      expect(body.messages.length).toBe(1)
      expect(body.cutoff).toBeNull()
      expect(body.hasOlder).toBe(false)
    } finally {
      srv.stop(true)
    }
  })
})

describe('GET /api/turns — история ходов переживает перезагрузку (круг №5)', () => {
  test('отдаёт сохранённые ходы пира; scope=sessions режет по той же границе', async () => {
    const store4 = new HistoryStore(join(tmp, 'turns-http-msgs.jsonl'))
    const turnStore = new TurnStore(join(tmp, 'turns-http.jsonl'))
    const mk = (id: string, startedAt: number, peer = 'boris'): StoredTurn => ({
      id, peer, runtime: 'claude', startedAt, endedAt: startedAt + 500, durationMs: 500,
      tokens: 100, afterId: 3, steps: [{ tool: 'Read', label: 'a.ts', input: '{}', output: 'ok' }],
    })
    turnStore.append(mk('boris:1000', 1000)) // старый — вне двух последних сессий
    turnStore.append(mk('boris:9000', 9000)) // внутри
    turnStore.append(mk('linus:9000', 9000, 'linus'))
    const srv = startConsoleServer({
      port: 0,
      owner: 'arthur',
      hub: new MessageHub(),
      store: store4,
      turns: turnStore,
      env,
      send: async () => ({ ok: true }),
      sessionStarts: () => [9500, 5000], // граница предпоследней сессии = 5000
    })
    try {
      const scoped = await fetch(`http://127.0.0.1:${srv.port}/api/turns?peer=boris&scope=sessions`)
        .then(r => r.json() as Promise<{ turns: StoredTurn[] }>)
      expect(scoped.turns.map(t => t.id)).toEqual(['boris:9000']) // старый отсечён
      expect((scoped.turns[0].steps[0] as StoredToolStep).output).toBeUndefined() // tool bodies require a separate authorized disclosure
      const all = await fetch(`http://127.0.0.1:${srv.port}/api/turns?peer=boris`)
        .then(r => r.json() as Promise<{ turns: StoredTurn[] }>)
      expect(all.turns.map(t => t.id)).toEqual(['boris:1000', 'boris:9000']) // без scope — всё
      const bad = await fetch(`http://127.0.0.1:${srv.port}/api/turns?peer=НЕ_ПИР`)
      expect(bad.status).toBe(400)
    } finally {
      srv.stop(true)
    }
  })

  test('без стора ходов эндпоинт честно пуст, а не падает', async () => {
    const srv = startConsoleServer({ port: 0, owner: 'arthur', hub: new MessageHub(), env, send: async () => ({ ok: true }) })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/turns?peer=boris`)
      expect(res.status).toBe(200)
      expect(((await res.json()) as { turns: unknown[] }).turns).toEqual([])
    } finally {
      srv.stop(true)
    }
  })
})

describe('GET /api/messages — durable history queries', () => {
  test('peer filter + before pagination against the store', async () => {
    const all = await fetch(`${base}/api/messages?peer=boris&limit=5`).then(r => r.json() as Promise<{ messages: Array<{ id: number }> }>)
    expect(all.messages.length).toBeGreaterThan(0)
    const newest = all.messages.at(-1)!.id
    const page = await fetch(`${base}/api/messages?peer=boris&limit=3&before=${newest}`).then(
      r => r.json() as Promise<{ messages: Array<{ id: number }> }>,
    )
    for (const m of page.messages) expect(m.id).toBeLessThan(newest)
  })
})

describe('CONTROL_COMMANDS contract', () => {
  test('every mapped fleet verb is one the daemon documents', () => {
    const documented = new Set(['wake', 'stop', 'start', 'new', 'refresh', 'interrupt', 'compact'])
    for (const { fleet } of Object.values(CONTROL_COMMANDS)) expect(documented.has(fleet)).toBe(true)
  })
})

test('legacy direct browser image + document: rejected receipt, not partial or unknown',async()=>{
  const id=crypto.randomUUID(),count=sent.length
  const form=new FormData()
  form.append('peer','boris');form.append('message','keep this draft')
  form.append('files',new File(['doc'],'notes.txt'))
  form.append('files',new File([new Uint8Array([255,216,255])],'photo.jpg',{type:'image/jpeg'}))
  const request=()=>fetch(base+'/api/send',{method:'POST',headers:{origin:base,'sec-fetch-site':'same-origin','x-chat-id':id},body:form})
  expect(await (await request()).json()).toMatchObject({ok:false,peer:'boris',chatId:id,status:'rejected'})
  expect(await (await fetch(base+'/api/send-status?peer=boris&id='+id)).json()).toMatchObject({status:'rejected'})
  expect((await request()).status).toBe(409)
  expect(sent.length).toBe(count)
})
