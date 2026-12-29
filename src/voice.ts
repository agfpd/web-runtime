// Voice bridge (веха 3) — the console's window into the host's voice-connect
// provider (~/.iapeer/providers/voice-connect/README.md): an OpenAI-compatible HTTP
// facade on loopback. Discovery is the provider's registration slot
// <IAPEER_ROOT>/voice-provider.json (endpoint + routes); WEB_RUNTIME_VOICE_ENDPOINT
// overrides for non-standard installs. No provider → the console degrades honestly
// (mic/speaker affordances hide; the endpoints answer 503).
//
// Формат: браузерная запись приходит в родном контейнере MediaRecorder'а
// (webm/opus в Chrome, mp4/AAC в Safari — ogg-контейнер запись не отдаёт нигде);
// whisper-STT принимает оба. Answer-голос — .ogg/opus от TTS (портируемость с
// telegram живёт на этой стороне).

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { resolveIapeerRoot } from './manifest.ts'

const VOICE_TIMEOUT_MS = Number(process.env.WEB_RUNTIME_VOICE_TIMEOUT_MS ?? '') || 60_000
/** TTS input cap: the speech facade is synchronous; a book-length text would hold
 *  the HTTP worker for minutes. ~2k chars matches voice-connect's own sync bound. */
export const TTS_TEXT_LIMIT = Number(process.env.WEB_RUNTIME_TTS_LIMIT ?? '') || 2000

export interface VoiceProvider {
  endpoint: string
  ttsPath: string
  sttPath: string
  healthPath: string
  version?: string
}

/** Resolve the voice provider: env override > the provider registration slot. */
export function resolveVoiceProvider(env: NodeJS.ProcessEnv = process.env): VoiceProvider | null {
  const override = env.WEB_RUNTIME_VOICE_ENDPOINT?.trim()
  if (override) {
    try {
      const base = new URL(override).origin
      return { endpoint: base, ttsPath: '/v1/audio/speech', sttPath: '/v1/audio/transcriptions', healthPath: '/health' }
    } catch {
      return null
    }
  }
  const path = join(resolveIapeerRoot(env), 'voice-provider.json')
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint : ''
    const base = new URL(endpoint).origin
    const routes = (raw.routes ?? {}) as Record<string, unknown>
    const route = (key: string, fallback: string): string =>
      typeof routes[key] === 'string' && (routes[key] as string).startsWith('/') ? (routes[key] as string) : fallback
    return {
      endpoint: base,
      ttsPath: route('tts', '/v1/audio/speech'),
      sttPath: route('stt', '/v1/audio/transcriptions'),
      healthPath: route('health', '/health'),
      ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    }
  } catch {
    return null
  }
}

export type TtsResult =
  | { ok: true; body: ReadableStream<Uint8Array> | null; contentType: string; engine?: string }
  | { ok: false; status: number; error: string }

export async function voiceTts(
  text: string,
  opts: { voice?: string; lang?: string; engine?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<TtsResult> {
  const provider = resolveVoiceProvider(env)
  if (!provider) return { ok: false, status: 503, error: 'voice provider is not registered on this host' }
  try {
    const res = await fetch(`${provider.endpoint}${provider.ttsPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: text, ...(opts.voice ? { voice: opts.voice } : {}), ...(opts.lang ? { lang: opts.lang } : {}), ...(opts.engine ? { engine: opts.engine } : {}) }),
      signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      return { ok: false, status: 502, error: `tts failed: ${res.status} ${detail.slice(0, 300)}`.trim() }
    }
    const engine = res.headers.get('x-voice-engine') ?? undefined
    return { ok: true, body: res.body, contentType: res.headers.get('content-type') ?? 'audio/ogg', ...(engine ? { engine } : {}) }
  } catch (err) {
    return { ok: false, status: 502, error: `voice provider unreachable: ${err instanceof Error ? err.message : String(err)}` }
  }
}

export type SttResult = { ok: true; text: string; engine?: string } | { ok: false; status: number; error: string }

// The browser may submit a transcript as the owner's words. JSON parse
// failure must never select the plain-text contract or expose diagnostics.
function transcript(media: string | undefined, raw: string): string | undefined {
  let text = raw.trim()
  if (media === 'application/json') {
    let body: unknown
    try { body = JSON.parse(raw) } catch { return }
    if (!body || typeof body !== 'object' || !('text' in body) ||
        typeof body.text !== 'string' || Object.keys(body).length !== 1) return
    text = body.text.trim()
  } else if (media !== 'text/plain') return
  // A text-mode recognizer behind the facade can pass through an error page
  // or an object envelope even inside {text}. Leave ordinary speech alone.
  if (/^<(?:!doctype\s+html|html|head|body)\b/i.test(text) || /^(?:\{\s*["}]|\[\s*\{)/.test(text)) return
  return text
}

export async function voiceStt(
  file: File,
  opts: { lang?: string; prompt?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<SttResult> {
  const provider = resolveVoiceProvider(env)
  if (!provider) return { ok: false, status: 503, error: 'voice provider is not registered on this host' }
  try {
    const form = new FormData()
    form.append('file', file, file.name || 'voice.webm')
    if (opts.lang) form.append('language', opts.lang)
    if (opts.prompt) form.append('prompt', opts.prompt)
    const res = await fetch(`${provider.endpoint}${provider.sttPath}`, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
    })
    if (res.status !== 200) {
      await res.body?.cancel()
      return { ok: false, status: 502, error: 'stt failed: HTTP ' + res.status }
    }
    const media = res.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    const text = transcript(media, await res.text())
    if (text === undefined) return { ok: false, status: 502, error: 'invalid stt response' }
    if (!text) return { ok: false, status: 502, error: 'stt returned empty text' }
    return { ok: true, text }
  } catch {
    return { ok: false, status: 502, error: 'stt request failed' }
  }
}
