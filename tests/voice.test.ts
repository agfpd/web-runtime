// Веха 3: голосовые маршруты консоли (стабы провайдера) + discovery.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageHub, startConsoleServer } from '../src/server.ts'
import { resolveVoiceProvider } from '../src/voice.ts'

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
