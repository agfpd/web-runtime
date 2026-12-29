// Веха 3: голосовые маршруты консоли (стабы провайдера) + discovery.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageHub, startConsoleServer } from '../src/server.ts'
import { resolveVoiceProvider, voiceStt } from '../src/voice.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-voice-'))
const root = join(tmp, '.iapeer')
const env = { ...process.env, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1' } as NodeJS.ProcessEnv
delete (env as Record<string, unknown>).WEB_RUNTIME_VOICE_ENDPOINT
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

describe('resolveVoiceProvider', () => {
  test('absent slot → null; slot json → endpoint + routes; env override wins', () => {
    expect(resolveVoiceProvider(env)).toBeNull()
    mkdirSync(root, { recursive: true })
    writeFileSync(
      join(root, 'voice-provider.json'),
      JSON.stringify({ endpoint: 'http://127.0.0.1:8127', version: '0.3.1', routes: { tts: '/v1/audio/speech', stt: '/v1/audio/transcriptions', health: '/health' } }),
    )
    const p = resolveVoiceProvider(env)!
    expect(p.endpoint).toBe('http://127.0.0.1:8127')
    expect(p.ttsPath).toBe('/v1/audio/speech')
    expect(p.version).toBe('0.3.1')
    const o = resolveVoiceProvider({ ...env, WEB_RUNTIME_VOICE_ENDPOINT: 'http://127.0.0.1:9999/x' } as NodeJS.ProcessEnv)!
    expect(o.endpoint).toBe('http://127.0.0.1:9999')
  })
})

describe('STT provider boundary', () => {
  // Use the real multipart bridge, never a registered service. A transcript
  // may become an owner message; a provider diagnostic must never become one.
  async function recognize(response: Response, container = 'webm') {
    const received: unknown[] = []
    const facade = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        // Bun's multipart reader infers video/* from the filename; inspect the wire type.
        const type = (await req.clone().text()).match(/^Content-Type: (.*)$/im)?.[1]
        const form = await req.formData()
        const file = form.get('file') as File
        received.push([req.method, new URL(req.url).pathname, file.name, type,
          await file.text(), form.get('language'), form.get('prompt')])
        return response
      },
    })
    try {
      const file = new File(['synthetic'], 'voice.' + container, { type: 'audio/' + container })
      const result = await voiceStt(file, { lang: 'ru', prompt: 'hint' }, {
        ...env, WEB_RUNTIME_VOICE_ENDPOINT: 'http://127.0.0.1:' + facade.port,
      })
      expect(received).toEqual([['POST', '/v1/audio/transcriptions', file.name, file.type, 'synthetic', 'ru', 'hint']])
      return result
    } finally { facade.stop(true) }
  }

  test('accepts the JSON and plain text contracts, not just JSON-looking words', async () => {
    const text = 'Обычный текст [привет]\n«Да», 42'
    expect(await recognize(Response.json({ text: ' ' + text + '\n' }), 'mp4')).toEqual({ ok: true, text })
    for (const value of ['42', '"Привет"', '[шум] голос']) {
      const body = new Response(' ' + value + '\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } })
      expect(await recognize(body)).toEqual({ ok: true, text: value })
    }
  })

  test('rejects malformed and non-transcript JSON, including errors with a text field', async () => {
    for (const body of [
      '{"text":', '{}', 'null', '"phrase"', '[{"text":"phrase"}]', '{"text":123}', '{"text":" "}',
      '{"error":{"message":"diagnostic"}}', '{"error":"diagnostic","text":"phrase"}', '{"ok":false,"text":"phrase"}',
    ]) {
      const result = await recognize(new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8' } }))
      expect(result).toMatchObject({ ok: false, status: 502 })
    }
  })

  test('rejects HTML, JSON envelopes passed through as text and non-final responses', async () => {
    for (const response of [
      new Response('Login', { headers: { 'content-type': 'text/html' } }),
      new Response(' <!DOCTYPE html><title>Login</title>'),
      Response.json({ text: '<html>Login</html>' }),
      new Response('{"error":{"message":"diagnostic"}}'),
      Response.json({ text: '{"error":"diagnostic","text":"phrase"}' }),
      new Response('{"text":'),
      Response.json({ text: 'not finished' }, { status: 202 }),
      new Response('not speech', { headers: { 'content-type': 'application/octet-stream' } }),
    ]) {
      expect(await recognize(response)).toMatchObject({ ok: false, status: 502 })
    }
  })

  test('never propagates provider error bodies to the HTTP response or logs', async () => {
    const result = await recognize(Response.json({ error: { message: 'private diagnostic' } }, { status: 500 }))
    expect(result).toMatchObject({ ok: false, status: 502 })
    expect(JSON.stringify(result)).not.toContain('private diagnostic')
  })
})

describe('voice HTTP surface (stubbed provider)', () => {
  const hub = new MessageHub()
  const server = startConsoleServer({
    port: 0,
    owner: 'arthur',
    hub,
    env,
    send: async () => ({ ok: true }),
    tts: async text => ({
      ok: true,
      body: new Blob([`OGG:${text}`]).stream() as ReadableStream<Uint8Array>,
      contentType: 'audio/ogg',
      engine: 'stub',
    }),
    stt: async file => ({ ok: true, text: `распознано ${file.name} ${file.size}b` }),
  })
  const base = `http://127.0.0.1:${server.port}`
  afterAll(() => server.stop(true))

  test('POST /api/voice/tts validates and streams audio back', async () => {
    const empty = await fetch(`${base}/api/voice/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  ' }),
    })
    expect(empty.status).toBe(400)
    const long = await fetch(`${base}/api/voice/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'а'.repeat(3000) }),
    })
    expect(long.status).toBe(400)
    const ok = await fetch(`${base}/api/voice/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'привет' }),
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('audio/ogg')
    expect(await ok.text()).toBe('OGG:привет')
  })

  test('POST /api/voice/stt takes multipart audio and returns the transcript', async () => {
    const form = new FormData()
    form.append('file', new File([new Uint8Array(64)], 'voice.webm', { type: 'audio/webm' }))
    const res = await fetch(`${base}/api/voice/stt`, { method: 'POST', body: form })
    const body = (await res.json()) as { ok: boolean; text: string }
    expect(res.status).toBe(200)
    expect(body.text).toBe('распознано voice.webm 64b')
    const missing = await fetch(`${base}/api/voice/stt`, { method: 'POST', body: new FormData() })
    expect(missing.status).toBe(400)
  })

  test('GET /api/voice/health reports the provider registration', async () => {
    const res = await fetch(`${base}/api/voice/health`)
    const body = (await res.json()) as { ok: boolean; voice: { endpoint: string } | null }
    expect(res.status).toBe(200)
    expect(body.voice?.endpoint).toBe('http://127.0.0.1:8127') // slot written in the discovery test
  })
})
