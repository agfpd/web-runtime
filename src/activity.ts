import {app,kinds,safeTitle,callType,externalStep,externalItem,useType,resultType} from './external.ts'
import {identifier} from './mcp.ts'
import {directMcp,mcpNames} from './mcp.ts'
import {restricted} from './visibility.ts'
import {turnStarts} from './panel.ts'
import {codexSessions,sessionCwd,sessionHead} from './sessionHead.ts'
import {InputPairs,type InputWitness} from './iapProof.ts'
import {CodexScope} from './codexScope.ts'
import {dialogEnd,dialogFile,dialogSource,readDialog,sameDialog,serviceInputBefore,webInput,type DialogInterval} from './dialogBinding.ts'
import {candidate,CodexAnswer,type Confirmation} from './answer.ts'
import {helperFallback,HelperSummaries} from './codexHelpers.ts'
import {supervisedRoot} from './supervised.ts'
// ActivityEngine — the live "what is the peer doing" channel (веха 2 of the
// working-product phase). Ported from telegram-runtime's transcript-polling design
// (its src/cli.ts activity section; functions COPIED, not imported — the package
// exposes no library surface) and EXTENDED for the console:
//
//   telegram keeps only `tool + short label` per gesture; the console keeps the FULL
//   tool input and tool result bodies (capped per event), thinking presence, text
//   blocks, context tokens and turn boundaries. Full bodies are fine here — the
//   console is the owner-only surface behind the operator's tunnel gate; the cap is
//   a transport bound (SSE frames), not a privacy clip.
//
// Sources (same contracts telegram-runtime consumes, verified against live files):
//   • claude: ~/.claude/projects/<slug(cwd)>/<newest>.jsonl — assistant lines carry
//     tool_use/thinking/text blocks + usage; user lines carry tool_result blocks.
//   • codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl — response_item payloads
//     (function_call / custom_tool_call / *_output / reasoning) + token_count.
//   • busy/turn-end: pane-log mtime quiescence (the supervisor repaints ~1Hz while
//     the peer works). The pane-log path comes from the supervisor's serve.json
//     (`paneLogPath`) — NOT hardcoded logs/lifecycle (infra peers live elsewhere).
//   • opencode: the core-owned journal <private_dir>/events.jsonl and state.json,
//     private_dir answered by the core in the fleet snapshot (see src/opencode.ts); busy comes from state.status, NOT pane mtime.
//   • any other runtime has NO source here: it is reported as unobservable, never
//     silently parsed as Claude (a wrong parser would mint someone else's history).
//   • live runtime: `iapeer live-runtime <p>` verb (TTL-cached), pane-mtime fallback.

import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'fs'
import { createHash } from 'node:crypto'
import { homedir } from 'os'
import { basename, join } from 'path'
import { spawnSync } from 'child_process'
import { activeAssessment, assessmentId, AssessmentTrace, type ActiveAssessment } from './assessment.ts'
import { NAME_RE } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'
import { extractIapEnvelopes, parseIapEnvelope, type IapEnvelope } from './envelope.ts'
import { isOwnConsoleEnvelope, liveCommitments } from './history.ts'
import { isSessionTransitionCommand } from './sessionTransitionGesture.ts'
import {
  OPENCODE_RUNTIME,
  OpencodeReducer,
  opencodeJournalPath,
  opencodeSessionStarts,
  opencodeStatusBusy,
  readJournalTail,
  readOpencodeState,
} from './opencode.ts'
import type { StoredComment, StoredInbound, StoredStep, StoredToolStep, StoredTurn } from './history.ts'

// ── tunables (env-overridable, web-namespaced) ─────────────────────────────────

const POLL_MS = Number(process.env.WEB_RUNTIME_ACTIVITY_POLL_MS ?? '') || 500
const SUMMARY_SCAN_MS = Number(process.env.WEB_RUNTIME_ACTIVITY_SCAN_MS ?? '') || 2000
const CODEX_WORK_MS = 10 * 60_000
const SUMMARY_TAIL_BYTES = 16 * 1024 * 1024
const PANELOG_BUSY_MS = Number(process.env.WEB_RUNTIME_PANELOG_BUSY_MS ?? '') || 4000
const CODEX_SESSION_WINDOW_MS = Number(process.env.WEB_RUNTIME_CODEX_WINDOW_MS ?? '') || 6 * 3600_000
/** Per-event body cap: full args/results are the product point, but a multi-MB tool
 *  result must not become a multi-MB SSE frame. Truncation is marked. */
export const EVENT_BODY_CAP = Number(process.env.WEB_RUNTIME_ACTIVITY_BODY_CAP ?? '') || 32_768
const LIVE_RUNTIME_TTL_MS = 5_000
const LIVE_RUNTIME_NEG_TTL_MS = 60_000
/** Транскрипт — источник конверта и добора шагов ТОЛЬКО если он живой: файл менялся
 *  не раньше, чем (старт хода − эта фора). Свежая сессия рождает НОВЫЙ файл на
 *  секунды ПОЗЖЕ pane-busy (замер 17.07: старт хода 11:29:21, файл born 11:29:22) —
 *  привязка на старте хода цепляла мёртвый файл прошлой сессии, и весь ход показывал
 *  и ЗАПИСЫВАЛ работу двухдневной давности (mrmechanic: конверт и шаги от 14.07 в
 *  ходе 17.07). Фора покрывает конверт, дописанный чуть раньше pane-busy, и лаг
 *  детекции (скан 2с + тик 0.5с). */
const TRANSCRIPT_LIVE_SLACK_MS = Number(process.env.WEB_RUNTIME_TRANSCRIPT_LIVE_SLACK_MS ?? '') || 15_000
/** OpenCode: `session.status idle` is a native observation, not a guarantee that no
 *  event is in flight (core docs/20). While an assistant message is open or a tool
 *  part is not terminal, the turn stays open — at most this long after the last
 *  journal activity, so a stale snapshot cannot wedge a turn forever. */
const OPENCODE_OPEN_WORK_GRACE_MS = Number(process.env.WEB_RUNTIME_OPENCODE_GRACE_MS ?? '') || 10_000
/** How much journal to replay into a fresh live reader's reducer (roles + seen parts). */
/** How long a console delivery pins the watched endpoint (covers queue + the turn). */
const DELIVERED_PIN_MS = Number(process.env.WEB_RUNTIME_DELIVERED_PIN_MS ?? '') || 10 * 60_000
const OPENCODE_PRIME_BYTES = Number(process.env.WEB_RUNTIME_OPENCODE_PRIME_BYTES ?? '') || 4 * 1024 * 1024

// ── event vocabulary ───────────────────────────────────────────────────────────

export type ActivityEvent =
  /** `turnId` — ИДЕНТИЧНОСТЬ хода (= id его будущей durable-записи, `peer:startedAtMs`),
   *  едет в КАЖДОМ событии. Доставка событий — at-least-once: ринг реплеится на каждый
   *  (ре)коннект SSE, и без идентичности клиент не отличал «тот же ход повторно» от
   *  «новый ход» — каждый вход в чат в окне «ход кончился, следующий не начался»
   *  плодил на экране полную копию хода (владелец 17.07 увидел свой ход ×3, копии
   *  вперемешку — «не в одном свертке все и дублируется»). С id клиент сходится:
   *  повторный ход НЕ создаёт второй объект — дубль непредставим.
   *
   *  `afterId` — ЯКОРЬ хода в хронологии ленты: id сообщения, на которое ход
   *  отвечает. Едет в событии, потому что источник истины тут ОДИН — сервер: он
   *  читает durable-стор целиком, а клиент видит лишь то, что успел загрузить.
   *  Клиент, считавший якорь сам, промахивался мимо непрогруженной истории и
   *  ставил живой ход в НАЧАЛО ленты (регресс порядка, 16.07). */
  | { kind: 'turn-start'; peer: string; ts: string; seq: number; turnId: string; runtime: string; afterId: number }
  | {
      kind: 'inbound'
      inputKey?: string
      at?: number
      peer: string
      ts: string
      seq: number
      turnId: string
      from: string
      fromRuntime: string
      fromIntelligence?: string
      sentAt?: string
      topic?: string
      body: string
      bodyTruncated?: boolean
      attachments?: string[]
    }
  /** Входящий IAP ПОСРЕДИ хода (mid-turn): пиру ответили, пока он работал. Причина
   *  хода едет отдельным событием `inbound` (шапка блока); этот — ШАГ ленты хода на
   *  своём месте по времени `at`. Владелец 17.07: «вижу что ты написал доку, но не
   *  вижу что он тебе написал — должно быть всё видно в истории». */
  | ({ kind: 'inbound-step'; peer: string; ts: string; seq: number; turnId: string } & StoredInbound)
  | (StoredToolStep & { kind: 'tool'; peer: string; ts: string; seq: number; turnId: string; callId?: string })
  | { kind: 'tool-result'; resultHash?:string; peer: string; ts: string; seq: number; turnId: string; callId?: string; output?: string; outputTruncated?: boolean; isError?: boolean }
  | { kind: 'thinking'; peer: string; ts: string; seq: number; turnId: string; chars?: number }
  | (StoredComment & { peer: string; ts: string; seq: number; turnId: string })
  | { kind: 'tokens'; peer: string; ts: string; seq: number; turnId: string; tokens: number }
  | { kind: 'turn-end'; peer: string; ts: string; seq: number; turnId: string; durationMs: number; tokens: number | null; steps: number; finalSeq?: number }

export interface PeerActivitySummary {
  peer: string
  busy: boolean
  /** ISO instant the current turn started (when busy). */
  since?: string
  runtime?: string
  tool?: string
  label?: string
  tokens?: number
}

// ── small ports from telegram-runtime (same semantics) ────────────────────────

export function shortToolName(name: string): string {
  if (name.startsWith('mcp__')) {
    const idx = name.lastIndexOf('__')
    if (idx >= 0 && idx + 2 < name.length) return name.slice(idx + 2)
  }
  return name
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** The short human gesture label (telegram parity) — shown in the card HEADER; the
 *  full input travels alongside in `input`. */
export function toolLabel(name: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const inp = input as Record<string, unknown>
  const short = shortToolName(name)
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
  if (short === 'Bash') {
    const desc = str(inp.description)
    if (desc) return oneLine(desc)
    const cmd = str(inp.command)
    if (cmd) return oneLine(cmd.trim().split(/\s+/)[0] ?? '')
    return undefined
  }
  if (short === 'Read' || short === 'Edit' || short === 'Write' || short === 'NotebookEdit') {
    const fp = str(inp.file_path) ?? str(inp.notebook_path)
    return fp ? oneLine(basename(fp)) : undefined
  }
  if (short === 'send_to_peer') return str(inp.personality)
  if (short === 'Skill') {
    const skill = str(inp.skill) ?? str(inp.name)
    return skill ? oneLine(skill) : undefined
  }
  if (short === 'Task' || short === 'Agent') {
    const sub = str(inp.subagent_type) ?? str(inp.description)
    return sub ? oneLine(sub) : undefined
  }
  const generic = str(inp.query) ?? str(inp.pattern) ?? str(inp.description)
  return generic ? oneLine(generic) : undefined
}

function codexCallArgs(args: unknown): Record<string, unknown> | undefined {
  if (typeof args !== 'string' || !args) return undefined
  try {
    const parsed: unknown = JSON.parse(args)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // Not structured function arguments.
  }
  return undefined
}

function isCodexShellTool(name: unknown): boolean {
  return name === 'exec_command' || name === 'shell' || name === 'bash'
}

function codexCallLabel(name: string, parsed: Record<string, unknown> | undefined): string | undefined {
  if (!parsed) return undefined
  if (typeof parsed.personality === 'string' && shortToolName(name) === 'send_to_peer') return parsed.personality
  const cmd = parsed.cmd ?? parsed.command
  if (isCodexShellTool(name) && typeof cmd === 'string') {
    return publicTitle(parsed.description) ?? commandLabel(cmd)
  }
  const fp = parsed.file_path ?? parsed.path
  if (typeof fp === 'string') return basename(fp)
  return undefined
}

// ── body capping / result flattening ───────────────────────────────────────────

export function capBody(value: string): { text: string; truncated: boolean } {
  if (value.length <= EVENT_BODY_CAP) return { text: value, truncated: false }
  return { text: value.slice(0, EVENT_BODY_CAP), truncated: true }
}

/** tool_result / *_output content → plain text. Claude: string or [{type:'text',…}];
 *  codex: JSON-string of [{type:'input_text', text}] (observed live) or plain text. */
export function flattenResultContent(content: unknown): string {
  if (typeof content === 'string') {
    // codex output is often a JSON-encoded array of {type,text} — unwrap if so.
    const trimmed = content.trim()
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return flattenResultContent(JSON.parse(trimmed))
      } catch {
        return content
      }
    }
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map(item => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          return (item as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content === 'object') {
    const text = (content as { text?: unknown }).text
    if (typeof text === 'string') return text
    try {
      return JSON.stringify(content)
    } catch {
      return String(content)
    }
  }
  return content === undefined || content === null ? '' : String(content)
}

// ── rich line parsers (the telegram parsers EXTENDED — full bodies kept) ───────

type RawEvent =
  | (StoredToolStep & { kind: 'tool'; callId?: string })
  | { kind: 'tool-result'; resultHash?:string; at?: number; callId?: string; output?: string; outputTruncated?: boolean; isError?: boolean }
  | { kind: 'thinking'; at?: number; chars?: number }
  | StoredComment
  | Confirmation
  | { kind: 'tokens'; at?: number; tokens: number }
  /** Входящий IAP в транскрипте хода. `boundary` — конверт лежит на строке-границе
   *  хода (может оказаться ПРИЧИНОЙ хода); конверт из очереди занятого пира
   *  (queue-operation) причиной не бывает по построению. Маршрут решает движок
   *  (routeInboundStep): причина → шапка, mid-turn → шаг, дубль/своё → дроп. */
  | ({ kind: 'inbound-step'; at?: number; boundary?: boolean } & StoredInbound)
  /** Turn boundary without an envelope (OpenCode: owner typed into the TUI). Never
   *  emitted to clients — it only delimits the current turn for backfill/cause. */
  | { kind: 'boundary'; at?: number; assessment?: boolean }

/** Реальное время строки транскрипта. Оба рантайма пишут ISO-`timestamp` (claude —
 *  верхним полем, codex — тоже; проверено на живых файлах). Это ИСТИННОЕ время
 *  события, в отличие от момента, когда его увидел наш опрос (шаг может пролежать
 *  в файле до 500мс). Лента строится по нему — «вся история последовательна». */
export function lineTime(obj: unknown): number | undefined {
  const o = obj as Record<string, any> | null
  const ts = o?.timestamp ?? o?.payload?.timestamp
  if (typeof ts !== 'string') return undefined
  const at = Date.parse(ts)
  return Number.isFinite(at) ? at : undefined
}

export function claudeRichEvents(obj: unknown, hiddenCalls?: Set<string>): RawEvent[] {
  const o = obj as Record<string, any> | null
  if (!o || o.isSidechain) return []
  const out: RawEvent[] = []
  if (o.type === 'assistant') {
    const content = o.message?.content
    if (Array.isArray(content)) {
      for (const c of content) {
        if (!c || typeof c !== 'object') continue
        if (resultType(c.type)&&typeof c.tool_use_id==='string'&&!hiddenCalls?.has(c.tool_use_id)){
          out.push({kind:'tool-result',callId:c.tool_use_id,isError:c.is_error===true})
          continue
        }
        if (useType(c.type) && typeof c.name === 'string') {
          if (c.name === 'Bash' && isSessionTransitionCommand(c.input?.command)) {
            if (typeof c.id === 'string') hiddenCalls?.add(c.id)
            continue
          }
          let input: string | undefined
          let inputTruncated: boolean | undefined
          if (c.input && typeof c.input === 'object' && Object.keys(c.input).length) {
            const capped = capBody(JSON.stringify(c.input, null, 1))
            input = capped.text
            if (capped.truncated) inputTruncated = true
          }
          out.push({
            kind: 'tool',
            ...(typeof c.id === 'string' ? { callId: c.id } : {}),
            tool: c.type==='tool_use'?shortToolName(c.name):'Action',
            ...(c.type!=='tool_use'&&identifier(c.name)?{actionName:c.name}:{}),
            ...directMcp(c.name),
            ...(toolLabel(c.name, c.input) !== undefined ? { label: toolLabel(c.name, c.input) } : {}),
            ...(input !== undefined ? { input } : {}),
            ...(inputTruncated ? { inputTruncated } : {}),
          })
        } else if (c.type === 'thinking') {
          out.push({ kind: 'thinking', ...(typeof c.thinking === 'string' ? { chars: c.thinking.length } : {}) })
        } else if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
          const capped = capBody(c.text)
          const done = o.message.stop_reason === 'end_turn' && !o.isApiErrorMessage && !o.message.error
          out.push({ kind: 'text', text: capped.text, ...(capped.truncated ? { textTruncated: true } : {}),
            ...(done ? {phase:'final_answer'} : o.message.stop_reason === 'tool_use' ? {phase:'commentary'} : {}) })
        }
      }
    }
    const u = o.message?.usage
    if (u && typeof u === 'object') {
      const n = (v: unknown): number => (typeof v === 'number' && v > 0 ? v : 0)
      const total = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens)
      if (total > 0) out.push({ kind: 'tokens', tokens: total })
    }
  } else if (o.type === 'user') {
    const content = o.message?.content
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c && typeof c === 'object' && resultType(c.type)) {
          if (hiddenCalls?.has(c.tool_use_id)) continue
          const flat = flattenResultContent(c.content)
          const capped = capBody(flat)
          out.push({
            kind: 'tool-result',
            ...(typeof c.tool_use_id === 'string' ? { callId: c.tool_use_id } : {}),
            output: capped.text,
            ...(capped.truncated ? { outputTruncated: true } : {}),
            ...(c.is_error === true ? { isError: true } : {}),
          })
        }
      }
    }
    // Входящий IAP на строке-границе (немедленная инъекция в свободную сессию):
    // конверт может оказаться ПРИЧИНОЙ хода — помечаем boundary, маршрут решит
    // движок. isMeta ("Tool loaded.", хук-заметки) и compact-summary исключены:
    // резюме компакции ЦИТИРУЕТ прошлые конверты — фантомный входящий (класс
    // ложных носителей из доки ядра по activity).
    if (!o.isMeta && !o.isCompactSummary && isTurnBoundary(o, 'claude')) {
      const inb = inboundFromNativeInput(inboundCarrierText(o, 'claude'))
      if (inb) out.push({ kind: 'inbound-step', boundary: true, ...inb })
    }
  } else if (o.type === 'queue-operation' && o.operation === 'enqueue' && typeof o.content === 'string') {
    // Пир ЗАНЯТ — доставка встала в очередь: mid-turn входящий по построению
    // (замер 17.07: ответ doc'а boris'у лёг enqueue-строкой, user-строки нет).
    // Берём ТОЛЬКО enqueue: remove и attachment/queued_command несут то же тело.
    const inb = inboundFromNativeInput(o.content)
    if (inb) out.push({ kind: 'inbound-step', ...inb })
  }
  return stampTime(out, lineTime(obj))
}

/** Проставить время строки всем её событиям (одна строка = один момент). */
function stampTime(events: RawEvent[], at: number | undefined): RawEvent[] {
  if (at === undefined) return events
  for (const e of events) e.at = at
  return events
}

function codexEventMessage(obj: unknown, itemType: 'UserMessage' | 'AgentMessage'): string {
  const o = obj as Record<string, any> | null
  if (o?.type !== 'event_msg') return ''
  const p = o.payload
  const legacy = itemType === 'UserMessage' ? 'user_message' : 'agent_message'
  if (p?.type === legacy && typeof p.message === 'string') return p.message
  // Codex 0.172.0 emits typed item completions instead of the legacy events.
  // Ignore model-context response_item/message copies and item-start events.
  if (p?.type !== 'item_completed' || p.item?.type !== itemType || !Array.isArray(p.item.content)) return ''
  const textType = itemType === 'UserMessage' ? 'text' : 'Text'
  return p.item.content
    .filter((c: any) => c?.type === textType && typeof c.text === 'string' && c.text)
    .map((c: { text: string }) => c.text)
    .join('\n')
}

function codexRichEventsRaw(obj: unknown, hiddenCalls?: Set<string>): RawEvent[] {
  const o = obj as Record<string, any> | null
  const p = o?.payload
  if (!p || typeof p !== 'object') return []
  const t = p.type
  if(o?.type==='event_msg'){
    if(!['user_message','agent_message','item_completed','token_count'].includes(t))return []
  }else if(o?.type!=='response_item'||t==='token_count')return []
  if (t === 'function_call' && typeof p.name === 'string') {
    const args = codexCallArgs(p.arguments)
    if (o?.type === 'response_item' && isCodexShellTool(p.name) && isSessionTransitionCommand(args?.cmd ?? args?.command)) {
      if (typeof p.call_id === 'string') hiddenCalls?.add(p.call_id)
      return []
    }
    const cua = p.namespace === 'mcp__cua_repl' && p.name === 'js'
    const label = cua ? publicTitle(args?.title) ?? 'Run automation' : codexCallLabel(p.name, args)
    const capped = typeof p.arguments === 'string' && p.arguments ? capBody(p.arguments) : undefined
    return [
      {
        kind: 'tool',
        ...(typeof p.call_id === 'string' ? { callId: p.call_id } : {}),
        tool: cua ? 'Computer Use' : shortToolName(p.name),
        ...(cua&&safeTitle(args?.title)?{caption:true}:{}),
        ...directMcp(p.name,p.namespace),
        ...(label !== undefined ? { label } : {}),
        ...(capped ? { input: capped.text, ...(capped.truncated ? { inputTruncated: true } : {}) } : {}),
      },
    ]
  }
  if (t === 'custom_tool_call' && typeof p.name === 'string') {
    const capped = typeof p.input === 'string' && p.input ? capBody(p.input) : undefined
    return [
      {
        kind: 'tool',
        ...(typeof p.call_id === 'string' ? { callId: p.call_id } : {}),
        tool: shortToolName(p.name),
        ...directMcp(p.name,p.namespace),
        ...(p.name === 'exec' ? { label: 'Run JavaScript' } : {}),
        ...(capped ? { input: capped.text, ...(capped.truncated ? { inputTruncated: true } : {}) } : {}),
      },
    ]
  }
  if (t === 'function_call_output' || t === 'custom_tool_call_output') {
    if (hiddenCalls?.has(p.call_id)) return []
    const capped = capBody(flattenResultContent(p.output))
    return [
      {
        kind: 'tool-result',
        ...(capped.text.startsWith('Script failed\n') ? { isError: true } : {}),
        ...(typeof p.call_id === 'string' ? { callId: p.call_id } : {}),
        output: capped.text,
        ...(capped.truncated ? { outputTruncated: true } : {}),
      },
    ]
  }
  if(o?.type==='response_item'&&callType(t)&&!['function_call','custom_tool_call','local_shell_call','tool_search_call','image_generation_call'].includes(t)){
    return [{...externalStep(p,t,t==='web_search_call'),...(typeof p.call_id==='string'?{callId:p.call_id}:{})}]
  }
  if(o?.type==='response_item'&&typeof t==='string'&&t.endsWith('_call_output')&&callType(t.slice(0,-7))&&typeof p.call_id==='string'&&!hiddenCalls?.has(p.call_id))
    return [{kind:'tool-result',callId:p.call_id,...(p.error!=null?{isError:true}:{})}]
  if (t === 'local_shell_call') return [{ kind: 'tool', tool: 'shell' }]
  if (t === 'tool_search_call') return [{ kind: 'tool', tool: 'tool_search' }]
  if (t === 'image_generation_call') return [{ kind: 'tool', tool: 'image_generation' }]
  if (t === 'reasoning') return [{ kind: 'thinking' }]
  const reply = codexEventMessage(obj, 'AgentMessage')
  if (reply.trim()) {
    const phase = t === 'item_completed' ? p.item.phase : p.phase
    // Only the public agent event can supply text. Never render a model
    // context copy, the terminal payload, or an unknown explicit channel.
    if (phase != null && phase !== 'commentary' && phase !== 'final_answer') return []
    const capped = capBody(reply)
    return [{ kind: 'text', text: capped.text, ...(phase ? {phase} : {}), ...(capped.truncated ? { textTruncated: true } : {}) }]
  }
  const inbound = inboundFromNativeInput(codexEventMessage(obj, 'UserMessage'))
  if (inbound) return [{ kind: 'inbound-step', boundary: true, ...inbound }]
  if (t === 'token_count') {
    const v = p.info?.last_token_usage?.input_tokens
    if (Number.isSafeInteger(v) && v > 0) return [{ kind: 'tokens', tokens: v }]
  }
  return []
}

export function codexRichEvents(obj: unknown, hiddenCalls?: Set<string>): RawEvent[] {
  return stampTime(codexRichEventsRaw(obj, hiddenCalls), lineTime(obj))
}

// ── transcript location (telegram port) ────────────────────────────────────────

/** Домашний каталог для поиска транскриптов. Берём из env, чтобы путь был
 *  конфигурируем (и проверяем — движок можно прогнать на песочнице, а не только
 *  на живом хосте). Иначе homedir() зашивает реальный HOME намертво. */
function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || homedir()
}

export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

function latestJsonl(dir: string): string | null {
  let best: { path: string; mtime: number } | null = null
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
      const p = join(dir, e.name)
      try {
        const m = statSync(p).mtimeMs
        if (!best || m > best.mtime) best = { path: p, mtime: m }
      } catch {}
    }
  } catch {
    return null
  }
  return best?.path ?? null
}

export function claudeTranscriptPath(cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return latestJsonl(join(homeDir(env), '.claude', 'projects', claudeProjectDirName(cwd)))
}

export function codexTranscriptPath(cwd: string, env: NodeJS.ProcessEnv = process.env, peer?:string): string | null {
  const dialog=peer?dialogSource(peer,cwd,env):undefined
  if(dialog!==undefined)return dialog?.path??null
  const root = codexSessions(env)
  const want = cwd.replace(/\/+$/, '').toLowerCase()
  const cutoff = Date.now() - CODEX_SESSION_WINDOW_MS
  const candidates: { path: string; mtime: number }[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try {
          const m = statSync(p).mtimeMs
          if (m >= cutoff) candidates.push({ path: p, mtime: m })
        } catch {}
      }
    }
  }
  walk(root, 0)
  candidates.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path))
  const matches:string[]=[]
  for (const c of candidates) {
    try {
      const metaCwd = sessionCwd(c.path)
      if (typeof metaCwd === 'string' && normalizeCwd(metaCwd)===want) {
        if(!peer)return c.path
        matches.push(c.path)
      }
    } catch {}
  }
  if(peer){
    const managed=readDialog(peer,cwd,env,true)
    if(managed!==undefined&&!managed?.legacyHost)return null
    if(managed||matches.length>1)return supervisedRoot(peer,matches,env,!!managed)
  }
  return matches[0]??null
}

/** Transcript of a cwd-addressed runtime. Explicit dispatch: an unknown runtime has
 *  NO transcript (null) — it used to fall through to the Claude discovery and parser. */
export function transcriptPathFor(cwd: string, runtime: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (runtime === 'codex') return codexTranscriptPath(cwd, env)
  if (runtime === 'claude') return claudeTranscriptPath(cwd, env)
  return null
}

/** Activity source for a peer's runtime: OpenCode is personality-addressed (the core
 *  journal), Claude/Codex are cwd-addressed transcripts. */
export function sourcePathFor(loc: PeerLocation, runtime: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if(runtime==='codex')return codexTranscriptPath(loc.cwd,env,loc.personality)
  if (runtime === OPENCODE_RUNTIME) {
    const path = opencodeJournalPath(loc.personality) // core-answered (fleet private_dir)
    return path && existsSync(path) ? path : null
  }
  return transcriptPathFor(loc.cwd, runtime, env)
}

export const OBSERVABLE_RUNTIMES = ['claude', 'codex', OPENCODE_RUNTIME] as const

const opencodeDeps = {
  capBody,
  inboundFromNativeInput,
  shortToolName,
}

export function newOpencodeReducer(): OpencodeReducer {
  return new OpencodeReducer(opencodeDeps)
}

function publicTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  return oneLine(value.slice(0, 180).replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ')) || undefined
}

// Only fixed vocabulary reaches the collapsed header. Never copy shell arguments,
// interpolate scripts, or treat command names as evidence of an IAP send.
function commandLabel(cmd: string): string {
  const names = new Set<string>(), utilities = new Set<string>()
  const source = cmd.slice(0, 2048)
  // Bounded lexer, not a shell. Stop on unsupported expansions and here-docs.
  let head = true
  for (let pos = 0; pos < source.length && names.size < 4;) {
    const c = source[pos]!
    if (/[ \t]/.test(c)) { pos++; continue }
    if (/[;&|\n]/.test(c)) { head = true; pos++; continue }
    if (c === '#') break
    const start = pos
    let quote = ''
    while (pos < source.length) {
      const ch = source[pos]!
      if (!quote && /[\s;&|]/.test(ch)) break
      if (quote !== "'") {
        if (ch === '\\') { pos += 2; continue }
        if (ch === '\x60' || (ch === '$' && /[({]/.test(source[pos+1] ?? '')) ||
            (!quote && /[()<>]/.test(ch))) { pos = source.length; quote = '?'; break }
      }
      if (quote === ch) quote = ''
      else if (!quote && (ch === "'" || ch === '"')) quote = ch
      pos++
    }
    if (quote || pos === start || (pos === source.length && cmd.length > pos)) break
    if (!head) continue
    const word = source.slice(start, pos)
    if (/^[A-Za-z_]\w*=/.test(word)) continue
    head = false
    if (/^(git|npm|bun)$/.test(word)) {
      const sub = source.slice(pos, pos + 30).match(/^[ \t]+(status|remote|ls-remote|diff|show|log|add|commit|push|fetch|switch|view|test|run|version|build)(?=[ \t;&|\n]|$)/)?.[1]
      names.add(sub ? word + ' ' + sub : word)
    } else if (/^(rg|grep|ls|cat|sed|find|head|tail|python3|node|curl)$/.test(word)) utilities.add(word)
  }
  const tags = [...names, ...utilities].slice(0, 4)
  return tags.length ? 'In command: ' + tags.join(' · ') : 'Run command'
}

function nativeCompletion(i: any): RawEvent | undefined {
  if(externalItem(i))return externalStep(i,i.type==='Extension'?i.kind:i.type,i.type==='Extension'&&i.kind==='web.search')
  if (i.type === 'FileChange' && i.changes && typeof i.changes === 'object' && !Array.isArray(i.changes)) {
    const files = Object.keys(i.changes)
    const paths = capBody(files.map(path => basename(path)).join('\n'))
    return { kind: 'tool', tool: 'Patch', ...kinds('Patch',Object.values(i.changes).map((c:any)=>c?.type)), label: files.length + (files.length === 1 ? ' file' : ' files'),
      input: paths.text, inputTruncated: paths.truncated, isError: i.status === 'failed',
      outcome: i.status === 'completed' ? 'finished' : i.status === 'failed' ? 'failed' : 'unknown' }
  }
  if (i.type === 'CommandExecution' && i.id.startsWith('exec-')) {
    const cmd = Array.isArray(i.command) && i.command.at(-1)
    if (typeof cmd !== 'string' || isSessionTransitionCommand(cmd)) return
    const failed = i.status === 'failed' || (typeof i.exit_code === 'number' && i.exit_code !== 0)
    // The wrapper already has the owner-visible input/output. Don't materialise
    // a second copy with values expanded by a helper.
    return { kind: 'tool', tool: 'Shell', ...kinds('Shell',Array.isArray(i.parsed_cmd)?i.parsed_cmd.map((c:any)=>c?.type):[]), label: commandLabel(cmd),
      outcome: failed ? 'failed' : i.status === 'completed' ? 'finished' : 'unknown',
      output: Number.isInteger(i.exit_code) ? 'Exit ' + i.exit_code : '', isError: failed }
  }
  // Nested MCP calls are native actions, not inferred children of the
  // preceding script. Direct calls already have their response_item card.
  if (i.type === 'McpToolCall' && i.id.startsWith('exec-') && typeof i.tool === 'string' &&
      !(i.server === 'iapeer' && i.tool === 'send_to_peer')) {
    const failed = i.status === 'failed' || i.result?.isError === true
    return {kind:'tool',tool:'MCP',isError:failed,...mcpNames(i.server,i.tool),...app(i),
      outcome:failed?'failed':i.status==='completed'?'finished':'unknown'}
  }
  if (i.type !== 'McpToolCall' || i.server !== 'iapeer' || i.tool !== 'send_to_peer') return
  const a = i.arguments
  if (typeof a?.personality !== 'string' || !NAME_RE.test(a.personality)) return
  const r = i.result?.structuredContent
  const dest = r?.delivered_to
  const failed = i.status === 'failed' || i.result?.isError === true || r?.ok === false
  const valid = !failed && i.status === 'completed' && r?.ok === true && dest?.personality === a.personality &&
    typeof dest.runtime === 'string' && NAME_RE.test(dest.runtime)
  const requested = typeof a.runtime === 'string' && NAME_RE.test(a.runtime) ? a.runtime : undefined
  const channel = valid ? dest.runtime : requested ? requested + ' (requested)' : 'channel unknown'
  const outcome = failed ? 'failed' : !valid ? 'unknown'
    : r.acceptance === 'pending' || r.unconfirmed === true ? 'pending'
    : r.queued === true || r.pending === true ? 'queued' : 'accepted'
  const body = capBody(typeof a.message === 'string' ? a.message : '')
  const error = failed ? capBody(flattenResultContent(i.result?.content)) : undefined
  return { kind: 'tool', tool: 'IAP', outbound: true, label: a.personality + ' · ' + channel,
    outcome, input: body.text, inputTruncated: body.truncated, isError: failed,
    ...(error ? { output: error.text, outputTruncated: error.truncated } : {}) }
}

/** One native transcript reader or backfill owns its hidden call IDs. */
export function nativeParser(runtime: string, hiddenCalls = new Set<string>(), trace = new AssessmentTrace(), session?: string,
  scope=new CodexScope(session),helpers?:HelperSummaries,requests=new Set<string>()): ((obj: unknown) => RawEvent[]) | null {
  if (runtime !== 'codex' && runtime !== 'claude') return null
  const completed = new Set<string>()
  const messages = new Set<string>()
  const inputs = new Set<string>()
  let knownStart=false
  const answer = new CodexAnswer()
  const direct = new Set<string>()
  const failed = new Set<string>()
  return obj => {
    if(runtime==='codex'&&!scope.accept(obj))return []
    const o = obj as Record<string, any> | null
    if (!o || o.isSidechain) return []
    const at = lineTime(o)
    if (runtime === 'codex') {
      const p = o.payload
      const {turn}=scope
      trace.bind(scope.session)
      if(scope.started){
        if(scope.dialog&&trace.id)trace.input('',undefined,turn)
        completed.clear(); direct.clear(); failed.clear(); requests.clear()
        inputs.clear();knownStart=true
        helpers?.reset()
        messages.clear(); answer.reset(turn)
      }
      const key = p?.turn_id ?? turn
      if(scope.dialog&&o.type==='event_msg'){
        // Native speech is ingested as ConsoleMessage. Do not render either
        // its public item or any of the compatibility mirrors here.
        if(p.type==='agent_message'||p.type==='user_message'||
           p.type==='item_completed'&&p.item?.type==='AgentMessage')return []
        if(p.type==='item_completed'&&p.item?.type==='UserMessage'){
          const id=p.item.id
          if(!turn||p.turn_id!==turn||p.thread_id!==scope.session||typeof id!=='string'||!id||inputs.has(id))return []
          const boundary=knownStart&&!inputs.size
          inputs.add(id)
          // Classify BEFORE assessment and envelope parsing, including on
          // replay. A later real IAP is a separate step, not a new cause.
          const origin=webInput(scope.dialog,p)
          if(origin){
            if(origin==='web')trace.input('',at,key)
            return []
          }
          const text=codexEventMessage(o,'UserMessage')
          if(text)trace.input(text,at,key)
          const inbound=inboundFromNativeInput(text)
          return inbound&&!trace.suppress(key)?stampTime([{kind:'inbound-step',boundary,...inbound,inputKey:inputKey(p)}],at):[]
        }
      }
      const text = codexEventMessage(o, 'UserMessage')
      if (text) trace.input(text, at, key)
      if (trace.suppress(key)) {
        if (typeof p?.call_id === 'string') hiddenCalls.add(p.call_id)
        return []
      }
      // Only the display reader coalesces helper requests. Exact replay
      // still sees the original source rows (including older commitments).
      if(helpers&&o.type==='response_item'){
        const rows=helpers.response(p,at,requests.has(p.call_id),!!turn&&!!trace.session)
        if(rows){
          if(p.type==='function_call'&&typeof p.call_id==='string')requests.add(p.call_id)
          return rows
        }
      }
      if(o.type==='response_item'&&callType(p?.type)){
        const id=p.call_id??p.id
        if(typeof id==='string')requests.add(id)
      }
      if (o.type === 'response_item' && p?.type === 'function_call' && typeof p.call_id === 'string' &&
          (p.name === 'mcp__iapeer__send_to_peer' || (p.namespace === 'mcp__iapeer' && p.name === 'send_to_peer'))) {
        direct.add(p.call_id)
      }
      if (o.type === 'event_msg' && p?.type === 'item_completed' &&
          (externalItem(p.item) || p.item?.type === 'McpToolCall' || p.item?.type === 'CommandExecution' || p.item?.type === 'FileChange' ||
           p.item?.type==='SubAgentActivity')) {
        const id = p.item.id
        if (!(session || trace.session) || p.thread_id !== (session || trace.session) ||
            (trace.session && p.thread_id !== trace.session) || !turn || p.turn_id !== turn ||
            typeof id !== 'string' || !id || completed.has(id)) return []
        if(p.item.type==='SubAgentActivity'){
          completed.add(id)
          const text=helpers?.project(p.thread_id,turn,p.item)
          if(text&&typeof text!=='string')return [text]
          return text?stampTime([{kind:'text',phase:'helper',text}],at):[]
        }
        if (['failed','error'].includes(p.item.status)||p.item.failure!=null||p.item.error!=null||p.item.result?.isError === true) failed.add(id)
        if(requests.has(id)&&(externalItem(p.item)||p.item.type==='CommandExecution'||p.item.type==='McpToolCall'&&!direct.has(id))){completed.add(id);return []}
        const event = nativeCompletion(p.item)
        if (!event) return []
        if (event.kind === 'tool' && event.outbound && direct.has(id)) {
          event.callId = id
          hiddenCalls.add(id) // receipt replaces the generic output too
        }
        completed.add(id)
        return stampTime([event], at)
      }
      if(o.type==='event_msg'&&p.type==='item_completed'&&p.item?.type==='AgentMessage'&&typeof p.item.id==='string'&&p.item.id){
        if(messages.has(p.item.id))return []
        messages.add(p.item.id)
      }
      const events = codexRichEvents(o, hiddenCalls)
      const correction=scope.dialog?undefined:answer.observe(o,turn,at,events[0]?.kind==='text'?events[0]:undefined)
      if(helpers&&scope.terminal)return [...helpers.finish(),...(correction?[correction]:events)]
      if(correction)return [correction]
      if (events[0]?.kind === 'tool-result' && failed.delete(p.call_id)) events[0].isError = true
      return events
    }
    trace.bind(o.sessionId)
    const queued = o.type === 'queue-operation' && o.operation === 'enqueue'
    const text = queued ? o.content : !o.isMeta && !o.isCompactSummary && isTurnBoundary(o, runtime)
      ? inboundCarrierText(o, runtime) : ''
    if (typeof text === 'string' && text) trace.input(text, at, o.uuid)
    const hidden = trace.suppress(text ? o.uuid : o.parentUuid)
    trace.remember(o.uuid, hidden)
    if (hidden) {
      if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
        for (const c of o.message.content) if (c?.type === 'tool_use' && typeof c.id === 'string') hiddenCalls.add(c.id)
      }
      return []
    }
    return claudeRichEvents(o, hiddenCalls)
  }
}

/** Is the peer working right now, by its runtime's source of truth. OpenCode: the
 *  producer's state.status (plus bounded in-flight work, see the grace window);
 *  Claude/Codex: pane-log repaint quiescence. */
export function runtimeBusy(
  personality: string,
  runtime: string,
  env: NodeJS.ProcessEnv = process.env,
  openWork?: () => boolean,
): boolean {
  if (runtime === OPENCODE_RUNTIME) {
    const st = readOpencodeState(personality)
    if (!st) return false
    if (opencodeStatusBusy(st.status)) return true
    return st.status === 'idle' && !!openWork?.() && Date.now() - st.lastActivityMs < OPENCODE_OPEN_WORK_GRACE_MS
  }
  const age = paneLogAgeMs(personality, runtime, env)
  return age !== null && age < PANELOG_BUSY_MS
}

// ── session windows (правка владельца: чат = последняя + предпоследняя сессия) ──
//
// Сессия агента ≡ его транскрипт: /new рвёт файл, сон/пробуждение — нет (resume
// дописывает тот же). Поэтому границы сессий берём из самих транскриптов — они
// историчны, ретроспективны и не требуют нового durable-состояния у консоли.
// (state/lifecycle/<id>.session для этого не годится: он живёт только пока сессия
// бодрствует — у спящего пира файла просто нет; проверено на живом хосте.)

/** Начало сессии по транскрипту: первая строка с временем, иначе birthtime файла. */
function transcriptStartedAt(path: string): number {
  try {
    const fd = openSync(path, 'r')
    try {
      const buf = Buffer.allocUnsafe(64 * 1024)
      const read = readSync(fd, buf, 0, buf.length, 0)
      for (const line of buf.toString('utf8', 0, read).split('\n')) {
        if (!line.trim()) continue
        let obj: Record<string, any>
        try {
          obj = JSON.parse(line)
        } catch {
          continue // хвост обрезан по границе буфера
        }
        const ts = obj.timestamp ?? obj.payload?.timestamp
        if (typeof ts === 'string') {
          const parsed = Date.parse(ts)
          if (Number.isFinite(parsed)) return parsed
        }
      }
    } finally {
      closeSync(fd)
    }
  } catch {}
  try {
    const st = statSync(path)
    return st.birthtimeMs || st.mtimeMs
  } catch {
    return 0
  }
}

function claudeTranscripts(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dir = join(homeDir(env), '.claude', 'projects', claudeProjectDirName(cwd))
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() && e.name.endsWith('.jsonl'))
      .map(e => join(dir, e.name))
      .map(p => ({ p, m: (() => { try { return statSync(p).mtimeMs } catch { return 0 } })() }))
      .sort((a, b) => b.m - a.m)
      .map(x => x.p)
  } catch {
    return []
  }
}

export const normalizeCwd=(cwd:string)=>cwd.replace(/\/+$/, '').toLowerCase()
function codexTranscripts(cwd:string,env:NodeJS.ProcessEnv){
  const key=normalizeCwd(cwd)
  return codexIndex(env,new Set([key])).get(key)??[]
}
export function codexIndex(env:NodeJS.ProcessEnv, wanted:Set<string>) {
  const root = codexSessions(env)
  const out: { p: string; m: number; cwd:string }[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try {
          const metaCwd = sessionCwd(p)
          if (typeof metaCwd === 'string' && wanted.has(normalizeCwd(metaCwd))) {
            out.push({ p, m: statSync(p).mtimeMs,cwd:normalizeCwd(metaCwd) })
          }
        } catch {}
      }
    }
  }
  walk(root, 0)
  const index=new Map<string,string[]>()
  for(const row of out.sort((a,b)=>b.m-a.m||a.p.localeCompare(b.p))){
    const files=index.get(row.cwd)??[]
    files.push(row.p)
    index.set(row.cwd,files)
  }
  return index
}

/** Начала N последних сессий пира (новейшая первой). Пустой массив = сессий не
 *  видно (пир без транскриптов: владелец, системные пиры) → границы нет. */
export function recentSessionStarts(
  personality: string,
  count = 2,
  env: NodeJS.ProcessEnv = process.env,
): number[] {
  const loc = locatePeer(personality, env)
  if (!loc) return []
  return locationStarts(loc,count,env)
}

export function locationStarts(loc:PeerLocation,count:number,env:NodeJS.ProcessEnv,index?:Map<string,string[]>,oc?:string|null){
  const starts: number[] = []
  for (const rt of loc.runtimes) {
    if (rt === OPENCODE_RUNTIME) {
      const journal = index?oc:opencodeJournalPath(loc.personality)
      if (journal) starts.push(...opencodeSessionStarts(journal).slice(0, count))
      continue
    }
    const dialog=rt==='codex'?readDialog(loc.personality,loc.cwd,env):undefined
    if(dialog===null)continue
    if(dialog){
      const seen=new Set<string>()
      for(const b of dialog.intervals){
        if(seen.has(b.threadId))continue
        seen.add(b.threadId)
        // The first HTTP submit can precede creation of session_meta.
        try{starts.push(Math.min(b.startedAt,sessionHead(b.path,b.fileKey)?.started||b.startedAt))}catch{}
      }
    }
    const files = rt === 'codex' ? (index?index.get(normalizeCwd(loc.cwd))??[]:codexTranscripts(loc.cwd, env)) : rt === 'claude' ? claudeTranscripts(loc.cwd, env) : []
    for (const f of dialog?files:files.slice(0, count)) {
      if(dialog?.managed.has(f))continue
      // The meta line alone can be larger than the generic timestamp probe.
      try{
        const at = rt==='codex'?sessionHead(f)?.started||transcriptStartedAt(f):transcriptStartedAt(f)
        if (at > 0&&(!dialog||dialog.legacyHost||dialog.first&&at<dialog.first)) starts.push(at)
      }catch{/* A journal may have rotated since the index scan. */}
    }
  }
  // Пир мог за день переключать рантайм — берём общий хвост по времени.
  return [...new Set(starts)].sort((a, b) => b - a).slice(0, count)
}

// ── peer location: registry + supervisor state ─────────────────────────────────

export interface PeerLocation {
  personality: string
  cwd: string
  runtimes: string[]
  defaultRuntime: string
}

export function profileRows(env:NodeJS.ProcessEnv):Record<string,any>[] {
  const path = join(resolveIapeerRoot(env), 'peers-profiles.json')
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { peers?: unknown }
    return Array.isArray(raw.peers) ? raw.peers : []
  }catch{return []}
}
export function locatePeer(personality:string,env:NodeJS.ProcessEnv=process.env,rows?:Record<string,any>[]):PeerLocation|null {
  if(!NAME_RE.test(personality))return null
  try {
    const entry = (rows??profileRows(env)).find(p => p?.personality === personality)
    if (!entry || typeof entry.cwd !== 'string' || !entry.cwd) return null
    const def = typeof entry.default_runtime === 'string' && entry.default_runtime ? entry.default_runtime : 'claude'
    const runtimes = Array.isArray(entry.runtimes)
      ? entry.runtimes.filter((r: unknown): r is string => typeof r === 'string')
      : [def]
    return { personality, cwd: entry.cwd, runtimes: [...new Set([def, ...runtimes])], defaultRuntime: def }
  } catch {
    return null
  }
}

/** Pane-log path: the supervisor's serve.json `paneLogPath` is authoritative
 *  (infra peers log outside logs/lifecycle); the conventional path is the fallback. */
export function paneLogPathFor(personality: string, runtime: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = resolveIapeerRoot(env)
  const servePath = join(root, 'state', 'supervisor', `${runtime}-${personality}.serve.json`)
  try {
    const serve = JSON.parse(readFileSync(servePath, 'utf8')) as { paneLogPath?: unknown }
    if (typeof serve.paneLogPath === 'string' && serve.paneLogPath) return serve.paneLogPath
  } catch {}
  return join(root, 'logs', 'lifecycle', `${runtime}-${personality}.log`)
}

export function paneLogAgeMs(personality: string, runtime: string, env: NodeJS.ProcessEnv = process.env): number | null {
  try {
    return Date.now() - statSync(paneLogPathFor(personality, runtime, env)).mtimeMs
  } catch {
    return null
  }
}

// live-runtime verb + TTL cache + pane-mtime fallback (telegram port, sync flavor —
// the verb answers from daemon state in single-digit ms on loopback).
const liveRuntimeCache = new Map<string, { runtime: string | null; at: number }>()

export function resolveActiveRuntime(loc: PeerLocation, env: NodeJS.ProcessEnv = process.env): string {
  const cached = liveRuntimeCache.get(loc.personality)
  if (cached) {
    const ttl = cached.runtime ? LIVE_RUNTIME_TTL_MS : LIVE_RUNTIME_NEG_TTL_MS
    if (Date.now() - cached.at < ttl && cached.runtime) return cached.runtime
    if (Date.now() - cached.at < ttl && !cached.runtime) return freshestRuntime(loc, env)
  }
  const bin = env.WEB_RUNTIME_IAPEER_BIN ?? env.IAP_BIN ?? 'iapeer'
  try {
    const r = spawnSync(bin, ['live-runtime', loc.personality], { timeout: 3000, encoding: 'utf8' })
    const out = (r.stdout ?? '').trim()
    if (r.status === 0 && out && loc.runtimes.includes(out)) {
      liveRuntimeCache.set(loc.personality, { runtime: out, at: Date.now() })
      return out
    }
  } catch {}
  liveRuntimeCache.set(loc.personality, { runtime: null, at: Date.now() })
  return freshestRuntime(loc, env)
}

function freshestRuntime(loc: PeerLocation, env: NodeJS.ProcessEnv): string {
  let best: { runtime: string; age: number } | null = null
  for (const rt of loc.runtimes) {
    const age = paneLogAgeMs(loc.personality, rt, env)
    if (age !== null && (!best || age < best.age)) best = { runtime: rt, age }
  }
  return best?.runtime ?? loc.defaultRuntime
}

// ── byte-offset transcript reader (telegram port, rich parse) ──────────────────

export interface RichReader {
  path: string
  poll: (active?: ActiveAssessment,withBoundaries?:boolean) => RawEvent[]
  trace: AssessmentTrace
  terminal?: () => boolean
  codex?:CodexScope
  seeded?:()=>boolean
  /** Native clocks only. Neither poll time nor pane heat extends a claim. */
  work?:{start?:number;at?:number}
  position?:()=>number
  /** OpenCode only: in-flight native work (open assistant message / running tool). */
  openWork?: () => boolean
}

/** Сколько хвоста транскрипта дочитывать, подключившись ПОСРЕДИ хода. */
const BACKFILL_BYTES = Number(process.env.WEB_RUNTIME_ACTIVITY_BACKFILL_BYTES ?? '') || 512 * 1024
/** Окно поиска конверта-причины. Шире, чем добор шагов: причина ценнее ранних шагов,
 *  а скан редкий (старт хода + считанные ретраи, не каждый poll), так что цена окна
 *  приемлема. Покрывает и подключение ПОСРЕДИ уже наработавшего >512КБ хода. */
const INBOUND_SCAN_BYTES = Number(process.env.WEB_RUNTIME_INBOUND_SCAN_BYTES ?? '') || 4 * 1024 * 1024

/** Начало хода в транскрипте: у codex — явный маркер task_started; у claude —
 *  строка реального входящего сообщения (user-строка БЕЗ tool_result: у результатов
 *  инструментов тот же тип, но они часть хода, а не его начало). */
function isTurnBoundary(obj: unknown, runtime: string): boolean {
  const o = obj as Record<string, any> | null
  if (!o) return false
  if (runtime === 'codex') return o.type === 'event_msg' && o.payload?.type === 'task_started'
  if (o.type !== 'user' || o.isSidechain) return false
  const content = o.message?.content
  if (typeof content === 'string') return true
  if (!Array.isArray(content)) return false
  return !content.some((c: any) => c && typeof c === 'object' && resultType(c.type))
}

/** Прочитать хвост транскрипта (окном maxBytes от конца) и разобрать в объекты строк.
 *  Общий примитив для добора шагов и для поиска конверта-причины: оба смотрят один и
 *  тот же хвост текущего хода. Обрезанная границей окна первая строка отбрасывается;
 *  недописанная прямо сейчас последняя строка молча пропускается. */
export function readTailObjects(path: string, maxBytes: number, end?: number,dialog?:DialogInterval,complete?:(offset:number)=>void,
  prime?:(input:unknown)=>void): unknown[] {
  let text: string, aligned=0
  try {
    if(dialog&&dialog.path!==path)return []
    const size = dialogEnd(dialog,end ?? statSync(path).size)
    const from = Math.max(dialog?.from??0, size - maxBytes)
    const len = size - from
    const buf = Buffer.allocUnsafe(len)
    const fd = openSync(path, constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try {
      if(dialog&&!dialogFile(dialog,fstatSync(fd)))throw Error('dialog changed')
      const read = readSync(fd, buf, 0, len, from)
      const bytes=dialog?buf.subarray(0,read).lastIndexOf(10)+1:read
      if(dialog&&prime&&from>dialog.from){
        // Drop through the first LF exactly as below. Even an empty tail
        // needs the ownership of the first new line we will poll. If the
        // whole window is a partial record, rewind to its actual beginning.
        let first=from
        if(bytes)first+=buf.indexOf(10)+1
        else while(first>dialog.from){
          const n=Math.min(65536,first-dialog.from),chunk=Buffer.allocUnsafe(n)
          first-=n
          if(readSync(fd,chunk,0,n,first)!==n)throw Error('short dialog read')
          const lf=chunk.lastIndexOf(10)
          if(lf>=0){first+=lf+1;break}
        }
        const input=serviceInputBefore(dialog,fd,first)
        if(input)prime(input)
        if(!bytes)complete?.(first)
      }
      if(dialog&&(bytes||from===dialog.from))complete?.(from+bytes)
      text = buf.toString('utf8', 0, bytes)
      aligned=from+bytes
    } finally {
      closeSync(fd)
    }
    if (from > (dialog?.from??0)) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : '' // первая строка обрезана окном — пропускаем
    }
  } catch(error) {
    if(dialog&&prime)throw error
    return []
  }
  const parsed: unknown[] = []
  let pos=aligned-Buffer.byteLength(text)
  for (const line of text.split('\n')) {
    const start=pos
    if(dialog)pos+=Buffer.byteLength(line)+1
    if (!line.trim()) continue
    try {
      const row=JSON.parse(line)
      if(dialog&&row&&typeof row==='object')physical.set(row,{offset:start,end:pos})
      parsed.push(row)
    } catch {
      // хвост может быть дописан прямо сейчас — неполная строка не страшна
    }
  }
  return parsed
}

/** Индекс последней границы хода в разобранном хвосте (−1 — границы нет в окне). */
function lastBoundaryIndex(parsed: unknown[], runtime: string): number {
  for (let i = parsed.length - 1; i >= 0; i--) if (isTurnBoundary(parsed[i], runtime)) return i
  return -1
}

/** Дочитать хвост и вернуть события ТЕКУЩЕГО хода (после последней его границы).
 *  Нужно, когда наблюдатель появился, пока пир уже работал: иначе шаги, сделанные
 *  до подключения, не видны — блок «Working» стоит пустым и раскрывать нечего. */
/** OpenCode journal tail reduced in order, with the index of each boundary. */
// Hash only already-visible gestures, and only when explicitly enabled.
// A native row can contain several calls, so include the call identity too.
export function bindSource(path: string, runtime: string, obj: unknown, events: RawEvent[]): RawEvent[] {
  for (const e of events) {
    if (e.kind === 'tool-result') {
      e.resultHash = createHash('sha256').update(JSON.stringify([runtime,e.callId,obj])).digest('hex')
      continue
    }
    if (e.kind !== 'tool'||helperFallback(e)) continue
    const origin = runtime === OPENCODE_RUNTIME ? runtime : basename(path)
    e.sourceHash = createHash('sha256').update(origin).digest('hex').slice(0,32) + createHash('sha256').update(JSON.stringify([runtime,origin,e.callId,e.tool,obj])).digest('hex')
  }
  return events
}

function reduceOpencodeTail(path: string, maxBytes: number, bind=false): RawEvent[] {
  const reducer = newOpencodeReducer()
  const events: RawEvent[] = []
  for (const obj of readJournalTail(path, maxBytes)) {
    const row = reducer.visible(obj) as RawEvent[]
    events.push(...(bind ? bindSource(path, OPENCODE_RUNTIME, obj, row) : row))
  }
  return events
}

function isBoundaryEvent(e: RawEvent): boolean {
  return e.kind === 'boundary' || (e.kind === 'inbound-step' && e.boundary === true)
}

export function backfillCurrentTurn(path: string, runtime: string, maxBytes = BACKFILL_BYTES, bind=false,end?:number,dialog?:DialogInterval): RawEvent[] {
  if (runtime === OPENCODE_RUNTIME) {
    const all = reduceOpencodeTail(path, maxBytes, bind)
    let bi = -1
    for (let i = all.length - 1; i >= 0; i--) if (isBoundaryEvent(all[i]!)) { bi = i; break }
    return all.slice(bi + 1)
  }
  const scope=runtime==='codex'?CodexScope.file(path,dialog):undefined
  const helpers=scope?new HelperSummaries(path,readTailObjects):undefined
  const parse = nativeParser(runtime, undefined, undefined, undefined,scope,helpers)
  if (!parse) return []
  let parsed:unknown[]
  try{parsed=readTailObjects(path,maxBytes,end,dialog,undefined,parse)}
  catch{return []} // unreadable provenance: no technical replay
  let bi = -1
  if(scope){
    const fence=new CodexScope(scope.session,dialog)
    for(let i=0;i<parsed.length;i++)if(fence.accept(parsed[i])&&fence.started)bi=i
  }else bi=lastBoundaryIndex(parsed,runtime)
  const events: RawEvent[] = []
  for (let i = 0; i < parsed.length; i++) {
    if(i===bi+1)helpers?.begin()
    const row = parse(parsed[i])
    if (i > bi) events.push(...(bind ? bindSource(path,runtime,parsed[i],row) : row))
  }
  return events
}

// ── inbound envelope: the CAUSE of the turn (не что делал, а почему пошёл) ───────
//
// The triggering IAP envelope lives in the transcript at the turn boundary. Its
// position differs by runtime and this is load-bearing:
//   • claude — the boundary line IS a `type:'user'` message whose content carries
//     the envelope (string, or an [image,text] array). Read it directly.
//   • codex  — the boundary is `event_msg/task_started`; the envelope arrives a few
//     lines LATER as an `event_msg` (legacy `user_message` or a typed
//     `item_completed/UserMessage`). We key on those rather than developer /
//     doctrine line (which may QUOTE an <iap> example — e.g. the peer's own system
//     prompt), never the `environment_context` bootstrap, and never the duplicate
//     `response_item/message` carrier. Choosing the wrong line would mint a phantom
//     cause from a quoted example.
// Envelope decoding reuses the hardened codec (envelope.ts, В37/В38): prose around
// the envelope (a "Новая сессия…" preamble) is skipped, quoted <iap> in a body never
// truncates, structurally-invalid false starts resync.

/** Плоский текст носителя-строки для поиска конверта. claude: message.content —
 *  строка или массив блоков (берём text-блоки); codex: native UserMessage event. */
function inboundCarrierText(obj: unknown, runtime: string): string {
  const o = obj as Record<string, any> | null
  if (!o) return ''
  if (runtime === 'codex') return codexEventMessage(o, 'UserMessage')
  if (o.type !== 'user') return ''
  const content = o.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(c => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/** Последний валидный IAP-конверт в тексте → StoredInbound, поля ВЕРБАТИМ. Тело
 *  капается по EVENT_BODY_CAP (защитно: реальные тела ≤16КБ по MESSAGE_LIMIT ядра, но
 *  многомегабайтная строка не должна стать SSE-кадром/строкой JSONL). `sentAt` — атрибут
 *  `ts` как есть, без переформатирования: префикс даты у залежавшегося сообщения —
 *  сигнал ядра «не свежее», свой рендер его бы стёр (доки 10). */
export function inboundFromText(text: string): StoredInbound | undefined {
  if (!text.includes('<iap ')) return undefined
  const { envelopes } = extractIapEnvelopes(text)
  if (!envelopes.length) return undefined
  let env: IapEnvelope
  try {
    env = parseIapEnvelope(envelopes[envelopes.length - 1])
  } catch {
    return undefined
  }
  const capped = capBody(env.message)
  const inbound: StoredInbound = { from: env.fromPersonality, fromRuntime: env.fromRuntime, body: capped.text }
  if (env.fromIntelligence) inbound.fromIntelligence = env.fromIntelligence
  if (env.sentAt) inbound.sentAt = env.sentAt
  if (env.topic) inbound.topic = env.topic
  if (capped.truncated) inbound.bodyTruncated = true
  if (env.attachments.length) inbound.attachments = env.attachments
  return inbound
}

// Core frames self-fresh --message before the arbitrary note. Check the first
// line of the native carrier, not the embedded IAP body or a suffix marker.
// The native turn boundary and assistant output still belong in history.
const FRESH_CONTINUATION_HEADER = /^\[iapeer continuation v1 id=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\]\n/

function inputKey(p:any){
  return createHash('sha256').update(JSON.stringify([p.thread_id,p.turn_id,p.item.id,p.item.client_id,p.item.content])).digest('hex')
}

function inboundFromNativeInput(text: string): StoredInbound | undefined {
  return assessmentId(text) || FRESH_CONTINUATION_HEADER.test(text) ? undefined : inboundFromText(text)
}

/** Конверт-причина ТЕКУЩЕГО хода из хвоста транскрипта (undefined — ход начат не по
 *  IAP: владелец написал в pane сам, /new без обёртки, либо конверт ещё не дописан).
 *
 *  `sinceMs` — нижняя граница ДОВЕРИЯ (движок знает её из контекста хода: старт хода
 *  − фора, конец последнего записанного хода, начало живого файла). С ней конверт
 *  ищется ХОДОМ ВПЕРЁД от границы доверия: первая граница с валидным конвертом и
 *  временем ≥ sinceMs — причина хода. Это закрывает ходы, где ПОСЛЕ конверта-причины
 *  легли user-строки БЕЗ конверта (mid-turn инъекции: "Tool loaded.", хук-заметки,
 *  события мониторов) — последняя граница конверта не несёт, хотя причина лежит
 *  границей раньше (замер 17.07: живой блок web-runtime «без конверта вообще»).
 *  Без `sinceMs` (нет доверенной опоры) — прежнее консервативное правило «только
 *  последняя граница»: честная омиссия лучше правдоподобно-чужого конверта. */
export function inboundForCurrentTurn(path: string, runtime: string, sinceMs?: number, maxBytes = INBOUND_SCAN_BYTES,end?:number): StoredInbound | undefined {
  if (runtime === OPENCODE_RUNTIME) {
    const boundaries = reduceOpencodeTail(path, maxBytes).filter(isBoundaryEvent)
    for (let i = boundaries.length - 1; i >= 0; i--) {
      const row = boundaries[i]
      if (row.kind === 'boundary' && row.assessment) { boundaries.splice(0, i + 1); break }
    }
    const asInbound = (e: RawEvent | undefined): StoredInbound | undefined => {
      if (!e || e.kind !== 'inbound-step') return undefined
      const { kind: _k, boundary: _b, at: _a, ...inb } = e
      return inb as StoredInbound
    }
    if (sinceMs !== undefined && sinceMs > 0) {
      for (const b of boundaries) {
        if (b.at === undefined || b.at < sinceMs) continue
        const got = asInbound(b)
        if (got) return got
      }
      return undefined
    }
    return asInbound(boundaries[boundaries.length - 1])
  }
  if (runtime !== 'codex' && runtime !== 'claude') return undefined
  const scope=runtime==='codex'?CodexScope.file(path):undefined
  const tail=readTailObjects(path,maxBytes,end)
  const parsed=scope?tail.filter(o=>scope.accept(o)&&(!isTurnBoundary(o,runtime)||scope.started)):tail
  const bi = lastBoundaryIndex(parsed, runtime)
  if (bi < 0) return undefined
  let floor = 0
  for (let i = parsed.length - 1; i >= 0; i--) {
    if (runtime === 'claude' && !isTurnBoundary(parsed[i], runtime)) continue
    if (assessmentId(inboundCarrierText(parsed[i], runtime))) { floor = i + 1; break }
  }
  if (floor > bi && runtime === 'claude') return undefined
  if (runtime === 'codex') {
    // Конверт — на первой native UserMessage-строке ОТ границы и дальше (task_started идёт
    // до неё). Пропускаем bootstrap/developer-строки, у которых конверта нет.
    for (let i = Math.max(bi, floor); i < parsed.length; i++) {
      const got = inboundFromNativeInput(inboundCarrierText(parsed[i], 'codex'))
      if (got) return got
    }
    return undefined
  }
  if (sinceMs !== undefined && sinceMs > 0) {
    for (let i = floor; i < parsed.length; i++) {
      if (!isTurnBoundary(parsed[i], 'claude')) continue
      const at = lineTime(parsed[i])
      if (at === undefined || at < sinceMs) continue
      const got = inboundFromNativeInput(inboundCarrierText(parsed[i], 'claude'))
      if (got) return got
    }
    return undefined
  }
  // claude без опоры: конверт на самой строке-границе.
  return inboundFromNativeInput(inboundCarrierText(parsed[bi], 'claude'))
}

const physical=new WeakMap<object,{offset:number;end:number}>()
export function createRichReader(path: string, runtime: string, startAtEof = true, bind?:()=>boolean, summaryOnly=false,
  dialog?:DialogInterval,replayAfter?:number,witness?:InputWitness): RichReader | null {
  let offset = 0
  let ino = 0
  try {
    const st = statSync(path)
    if(dialog&&(dialog.path!==path||!dialogFile(dialog,st)))return null
    offset = startAtEof ? dialogEnd(dialog,st.size) : dialog?.from??0
    ino = st.ino
  } catch {
    return null
  }
  const hiddenCalls = new Set<string>()
  let trace = new AssessmentTrace()
  const scope=runtime==='codex'?CodexScope.file(path,dialog):undefined
  const helpers=scope&&!summaryOnly?new HelperSummaries(path,readTailObjects):undefined
  const requests=new Set<string>()
  let parse = nativeParser(runtime, hiddenCalls, trace, undefined,scope,helpers,requests)
  const work:RichReader['work']=scope?{}:undefined
  if(scope&&parse&&work){
    const native=parse
    const pairs=witness&&dialog?new InputPairs(dialog,witness):undefined
    parse=obj=>{
      // Use exactly the same root, turn and assessment fences for the EOF
      // seed and the incremental stream. Metadata and child progress are
      // not work by this peer. A context-only tail cannot prove a start.
      if(helpers)helpers.actionAt=undefined
      const rows=native(obj)
      if(!scope.accepted)return rows
      if(pairs){
        if(scope.started||scope.terminal)pairs.reset(scope.started?scope.turn:undefined)
        try{pairs.observe(obj,physical.get(obj as object),rows.find(e=>e.kind==='inbound-step')?.inputKey)}
        catch{pairs.reset()}
      }
      if(scope.started||!scope.inTask){
        work.start=scope.started?lineTime(obj):undefined
        work.at=undefined
      }
      if(work.start&&scope.turn&&scope.session){
        const action=helpers?.actionAt
        if(action!==undefined&&action>=work.start&&action<=Date.now())work.at=Math.max(work.at??0,action)
        if(dialog){
          const p=(obj as any).payload,at=lineTime(obj)
          if(p?.thread_id===scope.session&&p.turn_id===scope.turn&&(p.item?.phase==='commentary'||p.item?.phase==='final_answer')&&
             at!==undefined&&at>=work.start&&at<=Date.now()&&
             codexEventMessage(obj,'AgentMessage').trim())work.at=Math.max(work.at??0,at)
        }
        for(const e of rows){
          if(e.at===undefined||e.at<work.start||e.at>Date.now()||helperFallback(e))continue
          if(e.kind==='tool-result'&&(!e.callId||!requests.has(e.callId)))continue
          if(e.kind==='tool'||e.kind==='tool-result'||e.kind==='tokens'||e.kind==='text'&&e.phase!=='helper')
            work.at=Math.max(work.at??0,e.at)
        }
      }
      return rows
    }
  }
  const seed:RawEvent[]=[]
  if (parse && startAtEof) {
    // Restore native ownership even when active/ was already unlinked.
    let tail:unknown[]
    try{tail=readTailObjects(path,summaryOnly?SUMMARY_TAIL_BYTES:INBOUND_SCAN_BYTES,offset,dialog,n=>{offset=n},parse)}
    catch{return null} // retry discovery, never open an unclassified cursor
    for (const obj of tail){
      const events=parse(obj)
      // A whole native task can finish while the supervisor is publishing
      // the first fileKey or while ps is pending. Only seed complete starts
      // observed since attach, never a sealed historical turn.
      if(dialog&&replayAfter!==undefined){
        const at=lineTime(obj)
        if(scope?.started&&at!==undefined&&at>replayAfter&&at<=Date.now())seed.push({kind:'boundary',at})
        if(seed.length)seed.push(...(bind?.()?bindSource(path,runtime,obj,events):events))
      }
    }
    if (!trace.session) {
      const stem = basename(path, '.jsonl')
      trace.bind(runtime === 'claude' ? stem : stem.match(/[a-f0-9-]{36}$/)?.[0])
    }
  }
  let openWork: (() => boolean) | undefined
  if (runtime === OPENCODE_RUNTIME) {
    // Stateful reducer: message roles and already-seen parts live in EARLIER lines.
    // Starting at EOF, prime it with the tail (outputs discarded) — otherwise a
    // part of a message begun before we attached has no role and is lost, or an
    // upserted snapshot re-emits a step that was already shown.
    const reducer = newOpencodeReducer()
    if (startAtEof) for (const obj of readJournalTail(path, OPENCODE_PRIME_BYTES)) reducer.reduce(obj)
    trace = reducer.trace
    parse = obj => reducer.visible(obj).filter(e => e.kind !== 'boundary' || !e.assessment) as RawEvent[]
    openWork = () => reducer.hasOpenWork()
  }
  if (!parse) return null
  const lineParse = parse
  /** Read complete lines of `file` from `from` up to `size`; returns parsed events and bytes consumed. */
  const readLines = (file: string, from: number, size: number, fence?: ActiveAssessment,withBoundaries=false): { events: RawEvent[]; consumed: number } => {
    const events: RawEvent[] = []
    if (size <= from) return { events, consumed: 0 }
    helpers?.begin()
    const buf = Buffer.allocUnsafe(size - from)
    const fd = openSync(file, constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    let read: number
    try {
      if(dialog&&!dialogFile(dialog,fstatSync(fd)))throw Error('dialog changed')
      read = readSync(fd, buf, 0, buf.length, from)
    } finally {
      closeSync(fd)
    }
    const text = buf.toString('utf8', 0, read)
    const lastNl = text.lastIndexOf('\n')
    if (lastNl < 0) return { events, consumed: 0 }
    const consumed = text.slice(0, lastNl + 1)
    let pos=from
    for (const line of consumed.split('\n')) {
      const start=pos
      if(dialog&&witness)pos+=Buffer.byteLength(line)+1
      if (!line.trim()) continue
      let obj: unknown
      try {
        obj = JSON.parse(line)
      } catch {
        continue
      }
      if(dialog&&witness&&obj&&typeof obj==='object')physical.set(obj,{offset:start,end:pos})
      const row = lineParse(obj)
      if(withBoundaries&&scope?.started)events.push({kind:'boundary',at:lineTime(obj)})
      if(bind?.()) bindSource(path,runtime,obj,row)
      if (row.some(e => e.kind === 'inbound-step') && !trace.realAt) trace.realAt = Date.now()
      // Between wake and native submit there is no header yet. Never use
      // the early fence to drop a positively identified real input.
      if (fence && !trace.id && trace.quiet(fence) &&
          !row.some(e => e.kind === 'inbound-step' || (e.at !== undefined && e.at < fence.atMs))) continue
      events.push(...row)
    }
    return { events, consumed: Buffer.byteLength(consumed, 'utf8') }
  }
  return {
    path,
    trace,
    ...(openWork ? { openWork } : {}),
    terminal:()=>!!scope?.terminal,
    seeded:()=>seed.length>0,
    codex:scope,work,position:()=>offset,
    poll(active,withBoundaries): RawEvent[] {
      try {
        // Path-based (reopened every poll), so a rename never pins us to the old file.
        const st = statSync(path)
        if(dialog&&(!dialogFile(dialog,st)||dialogEnd(dialog,st.size)<offset))throw Error('dialog changed')
        if(summaryOnly&&(st.ino!==ino||st.size<offset||dialogEnd(dialog,st.size)-offset>SUMMARY_TAIL_BYTES))throw Error('rollout changed')
        const pending=seed.splice(0)
        const drained: RawEvent[] = active&&!trace.id&&trace.quiet(active)
          ?pending.filter(e=>e.kind==='inbound-step'||e.at!==undefined&&e.at<active.atMs):pending
        if (st.ino !== ino) {
          // Rotated (core docs/20: events.jsonl → events.jsonl.1 before the append that
          // would cross 8 MiB). Lines appended to the old file after our last poll now
          // live in `.1` — drain them before restarting the new live file at 0.
          // The opencode reducer dedups by `seq`, so any re-read is harmless.
          try {
            const old = statSync(`${path}.1`)
            if (old.ino === ino) drained.push(...readLines(`${path}.1`, offset, old.size, active).events)
          } catch {}
          ino = st.ino
          offset = 0
          if(scope)Object.assign(scope,new CodexScope(scope.session))
          helpers?.reset()
          hiddenCalls.clear()
        } else if (st.size < offset) {
          // Truncated in place (not the OpenCode ABI).
          if(scope)Object.assign(scope,new CodexScope(scope.session))
          helpers?.reset()
          offset = 0
          hiddenCalls.clear()
        }
        const { events, consumed } = readLines(path, offset, dialogEnd(dialog,st.size), active,withBoundaries)
        offset += consumed
        return drained.length ? [...drained, ...events] : events
      } catch(error) {
        if(work)work.start=work.at=undefined
        if(summaryOnly)throw error // rediscover the owner instead of following a replacement
        return []
      }
    },
  }
}

// ── the engine ─────────────────────────────────────────────────────────────────

interface Watcher {
  peer: string
  loc: PeerLocation
  runtime: string
  reader: RichReader | null
  timer: ReturnType<typeof setInterval>
  turnActive: boolean
  turnStartedAt: number
  steps: number
  tokens: number | null
  seq: number
  /** Собираемый ход (правка владельца: история ходов переживает перезагрузку) —
   *  движок на сервере единственный, кто видит ход целиком, он же его и пишет. */
  turnSteps: StoredStep[]
  /** Last public speech in this accumulator. Neither a model message ID
   * nor a fingerprint is exposed to the client or saved in the ledger. */
  speech?: {step:StoredComment; seq:number; confirmed?:true}
  /** Только шаги-инструменты: результат прилетает по callId и дописывается в них.
   *  Реплики агента callId не имеют и сюда не попадают. */
  turnByCall: Map<string, StoredToolStep>
  /** Якорь хода: id сообщения консоли, на которое он отвечает. */
  turnAfterId: number
  /** Своё сообщение ещё не записано (гонка verdict/turn-start) — переякорим. */
  awaitingOwnMsg: boolean
  /** Конверт-причина хода (входящий IAP). null — ещё не найден или хода без IAP. */
  inbound: StoredInbound | null
  /** The owner's Web message is outside the activity trace, but still occupies
   * its cause slot. Later peer envelopes must stay between their neighbours. */
  ownerCause?: boolean
  /** Сколько раз пытались достать конверт (транскрипт мог отстать от pane-busy). */
  inboundTries: number
  /** Нижняя граница доверия для поиска конверта-причины (мс; 0 — опоры нет →
   *  консервативный поиск только по последней границе). См. inboundForCurrentTurn. */
  causeFloor: number
  /** Наблюдатель создан, когда пир УЖЕ работал → добрать шаги хода из хвоста. */
  attachedMidTurn: boolean
  /** Current-turn replay ring so a chat opened mid-turn sees the turn so far. */
  turnRing: ActivityEvent[]
  subscribers: Set<(e: ActivityEvent) => void>
  /** Watcher survives with zero subscribers only while the peer is busy (summary). */
  idleSince: number | null
}

const TURN_RING_CAP = 400
/** Сколько тиков подряд пытаться достать конверт-причину, пока он не появится в
 *  транскрипте. POLL_MS=500 → ~4с окна; дальше считаем, что хода без IAP (владелец
 *  написал в pane напрямую) — молча прекращаем, блок останется без шапки-причины. */
const INBOUND_MAX_TRIES = 8

/** Omit distributed over a union (plain Omit collapses union members). */
type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never

export interface ActivityEngineOptions {
  witness?:InputWitness
  ensureInput?:(interval:DialogInterval,key:string)=>void
  env?: NodeJS.ProcessEnv
  log?: (evt: string, fields: Record<string, unknown>) => void
  /** Per-peer gate (the /activity console toggle). */
  enabled?: (peer: string) => boolean
  /** Peers to scan for the panel summary (personalities). */
  listPeers?: () => string[]
  /** id последнего сообщения чата с пиром — якорь хода в хронологии ленты. */
  lastMessageId?: (peer: string) => number
  /** Завершённый ход — сюда; консоль пишет его в durable-стор. */
  onTurnComplete?: (turn: StoredTurn) => void
  /** Личность владельца — чтобы не дублировать конвертом его же сообщение,
   *  отправленное через эту консоль (оно уже стоит в ленте сообщением). */
  ownerPersonality?: string
  /** Конец последнего УЖЕ ЗАПИСАННОГО хода пира (мс). Добор хвоста не имеет права
   *  затаскивать работу, которая давно записана: после рестарта консоли наблюдатель
   *  создаётся заново, видит занятого пира и дочитывает от последней границы — а она
   *  может быть часовой давности. Живой замер 16.07: рестарт в 09:19:45 → ход
   *  09:19:47 затащил шаг от 08:28:21, уже лежавший в ходе 08:27:51→08:28:31. */
  lastRecordedTurnEnd?: (peer: string) => number
}

type BoardTurn={runtime:string;start?:number;long?:{cwd:string;reader?:RichReader|null}}

export class ActivityEngine {
  primaryEnabled = false
  private env: NodeJS.ProcessEnv
  private log: (evt: string, fields: Record<string, unknown>) => void
  private enabled: (peer: string) => boolean
  private listPeers: () => string[]
  private lastMessageId: (peer: string) => number
  private witness?:InputWitness
  private ensureInput?:ActivityEngineOptions['ensureInput']
  private onTurnComplete: ((turn: StoredTurn) => void) | null
  private ownerPersonality: string
  private lastRecordedTurnEnd: (peer: string) => number
  private watchers = new Map<string, Watcher>()
  private dialogMarks = new Map<string,string>()
  /** Endpoint the core actually delivered the console's last message to. */
  private delivered = new Map<string, { runtime: string; at: number }>()
  private solo = new Map<string,{runtime:string;at:number}>()
  private summary = new Map<string, PeerActivitySummary>()
  private summarySubscribers = new Set<() => void>()
  private scanTimer: ReturnType<typeof setInterval> | null = null

  constructor(opts: ActivityEngineOptions = {}) {
    this.env = opts.env ?? process.env
    this.log = opts.log ?? (() => {})
    this.enabled = opts.enabled ?? (() => true)
    this.listPeers = opts.listPeers ?? (() => [])
    this.lastMessageId = opts.lastMessageId ?? (() => 0)
    this.onTurnComplete = opts.onTurnComplete ?? null
    this.witness=opts.witness
    this.ensureInput=opts.ensureInput
    this.ownerPersonality = opts.ownerPersonality ?? ''
    this.lastRecordedTurnEnd = opts.lastRecordedTurnEnd ?? (() => 0)
  }

  /** Консоль записала сообщение ВЛАДЕЛЬЦА пиру — если ход уже стартовал (гонка
   *  verdict/turn-start), переякориваем его на это сообщение: ход отвечает на него. */
  noteOwnerMessage(peer: string, messageId: number): void {
    const w = this.watchers.get(peer)
    if (!w) return
    if (w.awaitingOwnMsg) {
      w.turnAfterId = messageId
      w.awaitingOwnMsg = false
    }
  }

  /** The core delivered a console message to `runtime` (delivery.delivered_to). That
   *  endpoint is authoritative for the activity that follows — the live runtime is
   *  NOT a selector when two endpoints of the peer are awake (docs/20-opencode). */
  noteDelivery(peer: string, runtime: string): void {
    this.delivered.set(peer, { runtime, at: Date.now() })
    const w = this.watchers.get(peer)
    if (w && !w.turnActive && w.runtime !== runtime && w.loc.runtimes.includes(runtime)) this.switchRuntime(w, runtime)
  }

  private quiet(peer: string, runtime: string, reader?: RichReader | null, fence?: ActiveAssessment | null): boolean {
    const active = fence === undefined ? activeAssessment(this.env, peer, runtime) : fence ?? undefined
    if (active && runtime === OPENCODE_RUNTIME) {
      const session = readOpencodeState(peer)?.sessionID
      if (session && session !== active.sessionId) return !!reader?.trace.id && session === reader.trace.session
      if (session && session !== reader?.trace.session) return true
    }
    return reader ? reader.trace.quiet(active) : !!active
  }

  /** The diagnostic snapshot carries raw pane activity. Omit that claim on
   * the owner panel; do not fabricate idle, alter lifecycle or hide warnings. */
  private lastVisible = new Map<string, { ms: number; runtime: string }>()
  projectFleet(snapshot: { peers?: any[] }): void {
    if (!Array.isArray(snapshot?.peers)) return
    this.solo.clear()
    const starts=turnStarts(this.env)
    const previous=this.board
    this.board=new Map()
    let profiles:ReturnType<typeof profileRows>|undefined
    for (const p of snapshot.peers) {
      if (typeof p?.personality !== 'string' || !Array.isArray(p.runtimes)) continue
      const endpoints=p.runtimes.filter((r:any)=>OBSERVABLE_RUNTIMES.includes(r?.runtime))
      const awake=endpoints.filter((r:any)=>r.status==='live')
      if(awake.length===1&&endpoints.every((r:any)=>['live','stopped'].includes(r.status))){
        const runtime=awake[0].runtime
        this.solo.set(p.personality,{runtime,at:Date.now()})
        if(this.delivered.get(p.personality)?.runtime!==runtime)this.delivered.delete(p.personality)
      }
      const w = this.watchers.get(p.personality)
      for (const rt of p.runtimes) {
        if (!OBSERVABLE_RUNTIMES.includes(rt?.runtime)) continue
        if (!this.quiet(p.personality, rt.runtime, w?.runtime === rt.runtime ? w?.reader : null)) continue
        if (rt.activity === 'working') delete rt.activity
        if (p.last_active_runtime === rt.runtime) {
          const prev = this.lastVisible.get(p.personality)
          p.last_active_ms = prev?.ms
          p.last_active_runtime = prev?.runtime
        }
      }
      const live=p.runtimes.filter((r:any)=>r.status==='live'&&r.activity==='working')
      const selected=live.find((r:any)=>r.runtime===w?.runtime)??live[0]
      if(selected){
        this.board.set(p.personality,{runtime:selected.runtime,start:starts.get(p.personality+':'+selected.runtime)})
      }else{
        const peer=p.personality
        // Missing activity is not unknown. Keep OpenCode's independent
        // state.json fallback, but never promote another runtime's pane.
        const oc=p.runtimes.some((r:any)=>r.runtime==='opencode'&&r.status==='live'&&!r.activity)
        this.board.set(peer,oc?undefined:null)
        if(p.runtimes.some((r:any)=>r.runtime==='codex'&&r.status==='live'&&r.activity==='unknown')&&this.enabled(peer)){
          const loc=locatePeer(peer,this.env,profiles??=profileRows(this.env))
          if(loc?.runtimes.includes('codex')&&(!p.cwd||p.cwd===loc.cwd)){
            const prev=previous?.get(peer)?.long
            const reader=prev?.cwd===loc.cwd?prev.reader:undefined
            this.board.set(peer,{runtime:'codex',long:{cwd:loc.cwd,reader}})
          }
        }
      }
      if (typeof p.last_active_ms === 'number') {
        this.lastVisible.set(p.personality, { ms: p.last_active_ms, runtime: p.last_active_runtime })
      }
    }
    this.scanLongTurns(true)
    this.notifySummary()
  }

  /** An observable runtime of the peer that is in a turn right now (other than
   *  `except`). Two endpoints may be awake at once (opencode + claude): the one
   *  that WORKS is the one to watch — a delivery pin or live-runtime must not hide it. */
  private busyRuntime(loc: PeerLocation, except?: string, control = false): string | null {
    for (const rt of loc.runtimes) {
      if (rt === except || !(OBSERVABLE_RUNTIMES as readonly string[]).includes(rt)) continue
      if (runtimeBusy(loc.personality, rt, this.env) && (control || !this.quiet(loc.personality, rt))) return rt
    }
    return null
  }

  /** Runtime a control verb (/stop /compact /new …) must name (docs/15: «a control
   *  action for the same dialogue must name the same runtime its send used»). With
   *  two endpoints awake the core refuses a runtime-less command, so the console
   *  always says which: the turn in progress → a working endpoint → the endpoint the
   *  console last delivered to → the live one. undefined: peer unknown. */
  controlRuntime(peer: string): string | undefined {
    const w = this.watchers.get(peer)
    const loc = w?.loc ?? locatePeer(peer, this.env)
    if (!loc) return undefined
    // A late receipt or a draining watcher cannot reselect an endpoint
    // which the latest panel snapshot shows has stopped.
    const sole=this.solo.get(peer)
    if(sole&&Date.now()-sole.at<LIVE_RUNTIME_TTL_MS&&loc.runtimes.includes(sole.runtime))return sole.runtime
    if (w?.turnActive) return w.runtime
    const working = this.busyRuntime(loc, undefined, true)
    if (working) return working
    const d = this.delivered.get(peer)
    if (d && loc.runtimes.includes(d.runtime)) return d.runtime
    return this.activeRuntime(loc)
  }

  /** Runtime to watch: the fresh delivery target when known, else the live one. */
  private activeRuntime(loc: PeerLocation): string {
    const d = this.delivered.get(loc.personality)
    if (d && Date.now() - d.at < DELIVERED_PIN_MS && loc.runtimes.includes(d.runtime)) return d.runtime
    return resolveActiveRuntime(loc, this.env)
  }

  private switchRuntime(watcher: Watcher, runtime: string): void {
    watcher.runtime = runtime
    const path = sourcePathFor(watcher.loc, runtime, this.env)
    watcher.reader = path ? this.readerFor(watcher.loc,runtime,path) : null
    this.log('activity.runtime', { peer: watcher.peer, runtime, source: path })
  }

  private readerFor(loc:PeerLocation,runtime:string,path:string){
    const b=runtime==='codex'?dialogSource(loc.personality,loc.cwd,this.env):undefined
    if(b===null||b&&path!==b.path)return null
    return b?this.dialogReader(b):createRichReader(path,runtime,true,()=>this.primaryEnabled)
  }

  private dialogReader(b:DialogInterval){
    const after=Math.max(this.lastRecordedTurnEnd(b.peer),Date.now()-TRANSCRIPT_LIVE_SLACK_MS)
    return createRichReader(b.path,'codex',true,()=>this.primaryEnabled,false,b,after,this.witness)
  }

  /** Read-only snapshot for an authorized disclosure. Never activate a watcher. */
  detailTurn(peer:string,id:string) {
    const w=this.watchers.get(peer)
    if (!w?.turnActive || id!==peer+':'+w.turnStartedAt) return
    return {runtime:w.runtime,steps:w.turnSteps,inbound:w.inbound??undefined}
  }

  detailEvents(peer: string): readonly ActivityEvent[] {
    return this.watchers.get(peer)?.turnRing ?? []
  }

  /** Live per-peer event stream for an open chat. Replays the current turn, then
   *  streams. Returns the unsubscribe. */
  subscribe(peer: string, fn: (e: ActivityEvent) => void): () => void {
    const watcher = this.ensureWatcher(peer)
    if (!watcher) return () => {}
    for (const e of watcher.turnRing) {
      try {
        fn(e)
      } catch {}
    }
    watcher.subscribers.add(fn)
    watcher.idleSince = null
    return () => {
      watcher.subscribers.delete(fn)
      if (!watcher.subscribers.size) watcher.idleSince = Date.now()
    }
  }

  subscribeSummary(fn: () => void): () => void {
    this.summarySubscribers.add(fn)
    if (!this.scanTimer) {
      this.scanTimer = setInterval(() => this.scan(), SUMMARY_SCAN_MS)
      this.scan()
    }
    return () => {
      this.summarySubscribers.delete(fn)
      if (!this.summarySubscribers.size && this.scanTimer) {
        clearInterval(this.scanTimer)
        this.scanTimer = null
      }
    }
  }

  private board?:Map<string,BoardTurn|null|undefined>

  // Fleet's Codex clock measures the age of task_started, not the age
  // of the last operation. Only supplement its explicit unknown verdict.
  private longStart(peer:string,reader?:RichReader|null){
    const {start,at}=reader?.work??{}
    const now=Date.now()
    if(start&&at&&now-start>CODEX_WORK_MS&&at<=now&&now-at<=CODEX_WORK_MS&&
       reader?.codex?.inTask&&!this.quiet(peer,'codex',reader))return start
  }

  private scanLongTurns(discover=false){
    let changed=false
    for(const [peer,entry] of this.board??[]){
      const long=entry?.long
      if(!long)continue
      const w=this.watchers.get(peer)
      let reader:RichReader|null|undefined
      if(!this.enabled(peer)||w&&(w.runtime!=='codex'||w.loc.cwd!==long.cwd))long.reader=null
      else if(w?.reader){
        reader=w.reader // never advance the chat reader's cursor
        long.reader=undefined
      }
      else{
        // With a quiet pane there may be no history watcher. Keep only
        // an EOF cursor for this projection; never create a ledger turn.
        const b=dialogSource(peer,long.cwd,this.env)
        if(b!==undefined||long.reader?.codex?.dialog){
          if(b&&sameDialog(b,long.reader?.codex?.dialog))Object.assign(long.reader!.codex!.dialog!,b)
          else long.reader=b?createRichReader(b.path,'codex',true,undefined,true,b):null
        }else if(long.reader===undefined||discover&&!long.reader?.codex?.inTask){
          const path=codexTranscriptPath(long.cwd,this.env,peer)
          if(path!==long.reader?.path)long.reader=path?createRichReader(path,'codex',true,undefined,true):null
        }
        try{long.reader?.poll();reader=long.reader}catch{long.reader=null}
      }
      const start=this.longStart(peer,reader)
      if(entry.start!==start){entry.start=start;changed=true}
    }
    return changed
  }

  summarySnapshot(): PeerActivitySummary[] {
    const result:PeerActivitySummary[]=[]
    for(const peer of this.board?.keys()??this.summary.keys()){
      const live=this.board?.get(peer), local=this.summary.get(peer)
      if(live===null||!this.enabled(peer))continue
      if(!live&&!local?.busy)continue
      const runtime=live?.runtime??local?.runtime
      const w=this.watchers.get(peer)
      let start=live?live.start:Date.parse(local?.since||'')
      if(live?.long){
        if(w&&(w.runtime!=='codex'||w.loc.cwd!==live.long.cwd))continue
        start=this.longStart(peer,w?.reader??live.long.reader)
        if(!start)continue
      }else if(!live){
        if(this.board&&runtime!=='opencode')continue
        if(runtime==='codex'){
          const reader=w?.reader
          start=reader?.work?.start
          if(!reader?.codex?.inTask||!start||start>Date.now()||
             Date.now()-start>CODEX_WORK_MS&&!this.longStart(peer,reader))continue
        }
      }
      if(runtime&&this.quiet(peer,runtime,w?.runtime===runtime?w?.reader:null))continue
      const row:PeerActivitySummary={peer,runtime,busy:true}
      if(start)row.since=new Date(start).toISOString()
      if(w?.turnActive&&w.runtime===runtime){
        // A native completion or paired result is NOT a running command.
        for(const step of Array.from(w.turnByCall.values()).reverse()){
          if(step.outbound||step.outcome||step.output!==undefined)continue
          if(live&&(!start||(step.at??w.turnStartedAt)<start))continue
          if(live?.long&&(!step.at||step.at>Date.now()||Date.now()-step.at>CODEX_WORK_MS))continue
          row.tool=restricted(step.tool)?'Tool':step.tool
          if(step.input&&restricted(step.input))break
          row.label=step.label
          // Keep the exact shell command local to the authenticated detail
          // handler. The standard summary endpoint never serializes label.
          if(step.input&&!step.inputTruncated&&(step.tool==='Bash'||isCodexShellTool(step.tool))){
            const args=codexCallArgs(step.input)
            const cmd=args?.cmd??args?.command
            if(typeof cmd==='string')row.label=cmd
          }
          break
        }
      }
      result.push(row)
    }
    return result
  }

  stop(): void {
    for (const w of this.watchers.values()) clearInterval(w.timer)
    this.watchers.clear()
    this.dialogMarks.clear()
    this.board?.clear()
    if (this.scanTimer) clearInterval(this.scanTimer)
    this.scanTimer = null
  }

  // ── internals ────────────────────────────────────────────────────────────────

  private ensureWatcher(peer: string, selected?:string): Watcher | null {
    const existing = this.watchers.get(peer)
    if (existing) return existing
    if (!this.enabled(peer)) return null
    const loc = locatePeer(peer, this.env)
    if (!loc) return null
    const runtime = this.busyRuntime(loc) ?? selected ?? this.activeRuntime(loc)
    const path = sourcePathFor(loc, runtime, this.env)
    const watcher: Watcher = {
      peer,
      loc,
      runtime,
      reader: path ? this.readerFor(loc,runtime,path) : null,
      timer: setInterval(() => this.tick(watcher), POLL_MS),
      turnActive: false,
      turnStartedAt: 0,
      steps: 0,
      turnSteps: [],
      turnByCall: new Map(),
      turnAfterId: 0,
      awaitingOwnMsg: false,
      inbound: null,
      inboundTries: 0,
      causeFloor: 0,
      // Пир уже занят в момент создания наблюдателя? Тогда первый же тик откроет
      // ход, которого мы не видели с начала — пометим для добора шагов.
      attachedMidTurn: runtimeBusy(peer, runtime, this.env),
      tokens: null,
      seq: 0,
      turnRing: [],
      subscribers: new Set(),
      idleSince: Date.now(),
    }
    this.watchers.set(peer, watcher)
    this.log('activity.watch', { peer, runtime, transcript: path })
    return watcher
  }

  /** Накопить событие в собираемый ход (шаги/тела/токены) — общий путь для живого
   *  тика и для добора шагов при подключении посреди хода. */
  private absorbStep(watcher: Watcher, raw: RawEvent): StoredToolStep | undefined {
    // Реплика агента — часть хода наравне с тулами и встаёт на СВОЁ место в
    // последовательности. В счётчик «N steps» не идёт: шаги — это действия.
    if (raw.kind === 'text') {
      watcher.turnSteps.push({
        kind: 'text',
        ...(raw.at !== undefined ? { at: raw.at } : {}),
        text: raw.text,
        ...(raw.phase ? {phase:raw.phase} : {}),
        ...(raw.textTruncated ? { textTruncated: true } : {}),
      })
    }
    if (raw.kind === 'tool') {
      const step: StoredToolStep = { ...(raw.at !== undefined ? { at: raw.at } : {}), tool: raw.tool }
      if(raw.sourceHash)step.sourceHash=raw.sourceHash
      if(raw.caption)step.caption=true
      if(raw.appName)step.appName=raw.appName
      if(raw.actionKinds)step.actionKinds=raw.actionKinds
      if(raw.webAction)step.webAction=raw.webAction
      if(raw.actionName)step.actionName=raw.actionName
      if(raw.mcpServer)step.mcpServer=raw.mcpServer
      if(raw.mcpTool)step.mcpTool=raw.mcpTool
      if (raw.outcome) {
        step.outcome = raw.outcome
        if (raw.outbound) step.outbound = true
        if (raw.isError) step.isError = true
        if (raw.output !== undefined) step.output = raw.output
        if (raw.outputTruncated) step.outputTruncated = true
      }
      if (raw.label !== undefined) step.label = raw.label
      if (raw.input !== undefined) {
        step.input = raw.input
        if (raw.inputTruncated) step.inputTruncated = true
      }
      const request = raw.outbound && raw.callId && watcher.turnByCall.get(raw.callId)
      if (request) {
        Object.assign(request, step, { at: request.at })
        return request
      }
      watcher.steps++
      watcher.turnSteps.push(step)
      if (raw.callId) {
        const prior = watcher.turnByCall.get(raw.callId)
        if (prior) prior.ambiguousCall = step.ambiguousCall = true
        watcher.turnByCall.set(raw.callId, step)
      }
      return step
    }
    if (raw.kind === 'inbound-step') {
      const { kind: _k, boundary: _b, at, ...inb } = raw
      watcher.turnSteps.push({ kind: 'inbound', ...(at !== undefined ? { at } : {}), ...inb })
    }
    if (raw.kind === 'tool-result' && raw.callId) {
      const step = watcher.turnByCall.get(raw.callId)
      if (step) {
        if (step.output !== undefined) step.ambiguousCall = true
        if (raw.resultHash) step.resultHash = raw.resultHash
        step.output = raw.output ?? ''
        if (raw.outputTruncated) step.outputTruncated = true
        if (raw.isError) step.isError = true
      }
    }
    if (raw.kind === 'tokens') watcher.tokens = raw.tokens
  }

  /** Живой ли транскрипт ДЛЯ ЭТОГО хода: файл менялся не раньше (старт хода − фора).
   *  Мёртвый файл прошлой сессии — не источник ни конверта, ни шагов. */
  private transcriptIsLive(path: string, startedAt:number): boolean {
    try {
      return statSync(path).mtimeMs >= startedAt - TRANSCRIPT_LIVE_SLACK_MS
    } catch {
      return false
    }
  }

  /** Добрать шаги ТЕКУЩЕГО хода из хвоста транскрипта (подключились посреди хода
   *  или перепривязались к живому файлу). Всё, что не новее конца последнего
   *  ЗАПИСАННОГО хода, — прошлое, не текущий ход (замер 16.07, фикс 0.17.1). */
  private catchUp(watcher: Watcher, path: string, end=watcher.reader?.codex?watcher.reader.position?.():undefined): void {
    if (this.quiet(watcher.peer, watcher.runtime, watcher.reader)) return
    const recordedUpTo = this.lastRecordedTurnEnd(watcher.peer)
    const dialog=watcher.reader?.codex?.dialog
    for (const raw of backfillCurrentTurn(path, watcher.runtime, dialog?INBOUND_SCAN_BYTES:BACKFILL_BYTES, this.primaryEnabled,end,dialog)) {
      if (raw.at !== undefined && recordedUpTo > 0 && raw.at <= recordedUpTo) continue
      this.ingest(watcher, raw)
    }
  }

  /** Одинаковый ли это конверт: причина хода не должна повториться шагом внутри
   *  него (тот же входящий читается и сканом причины, и ридером строк). */
  private sameInbound(a: StoredInbound, b: StoredInbound): boolean {
    return (
      a.from === b.from &&
      a.fromRuntime === b.fromRuntime &&
      (a.sentAt ?? '') === (b.sentAt ?? '') &&
      (a.topic ?? '') === (b.topic ?? '') &&
      JSON.stringify(a.attachments??[])===JSON.stringify(b.attachments??[]) &&
      a.body === b.body
    )
  }

  /** Маршрут входящего конверта из ридера: шапка-причина, mid-turn шаг или дроп.
   *  Правило доверия — то же, что у inboundForCurrentTurn (0.19.1): конверт на
   *  ГРАНИЦЕ со временем ≥ causeFloor при ещё не найденной причине — это причина
   *  (ридер просто увидел её раньше ретраев скана). Конверт из очереди занятого
   *  пира (не boundary) причиной не бывает — всегда mid-turn шаг. Без опоры доверия
   *  (causeFloor 0) boundary-конверт не трогаем: им владеет консервативный скан
   *  captureInbound — иначе тот же конверт встал бы и шапкой, и шагом. */
  private routeInboundStep(watcher: Watcher, raw: Extract<RawEvent, { kind: 'inbound-step' }>): 'cause' | 'step' | 'drop' {
    const { kind: _k, boundary, at, ...inb } = raw
    // Своё сообщение владельца через ЭТУ консоль уже стоит в ленте пузырём —
    // и причиной, и шагом оно было бы вторым экземпляром (правило 0.15.3).
    if (isOwnConsoleEnvelope(inb, this.ownerPersonality)) {
      if (boundary && !watcher.inbound) watcher.ownerCause = true
      return 'drop'
    }
    if(watcher.reader?.codex?.dialog)return boundary&&!watcher.inbound&&!watcher.ownerCause?'cause':'step'
    if (watcher.inbound && this.sameInbound(watcher.inbound, inb)) return 'drop'
    if (boundary && !watcher.inbound && !watcher.ownerCause) {
      if (watcher.causeFloor > 0 && at !== undefined && at >= watcher.causeFloor) return 'cause'
      return 'drop'
    }
    return 'step'
  }

  /** Единый вход события ридера в ход: живой тик и добор хвоста обязаны решать
   *  одинаково (конверты маршрутизируются, остальное — шаг как есть). */
  private ingest(watcher: Watcher, raw: RawEvent): void {
    if (raw.kind === 'boundary') return // delimiter only, never a step
    if(raw.kind==='confirm-final'){
      const spoken=watcher.speech
      if(spoken&&candidate(spoken.step)===raw.digest){
        spoken.step.phase='final_answer'
        spoken.confirmed=true
      }
      return
    }
    // The browser and durable store can only attach a result to a visible tool.
    // In particular, do not send orphan output over SSE after EOF attach, a
    // bounded backfill or a transcript rebind omitted the tool gesture.
    if (raw.kind === 'tool-result' && (!raw.callId || !watcher.turnByCall.has(raw.callId))) return
    if (raw.kind === 'inbound-step') {
      const route = this.routeInboundStep(watcher, raw)
      if (route === 'drop') return
      const interval=watcher.reader?.codex?.dialog
      if(interval&&raw.inputKey)try{this.ensureInput?.(interval,raw.inputKey)}catch{}
      const { kind: _k, boundary: _b, at, ...inb } = raw
      if (route === 'cause') {
        // Причина хода, пойманная ридером раньше скана: та же шапка, тот же вид.
        watcher.inbound = at===undefined?inb:{...inb,at}
        this.emit(watcher, { kind: 'inbound', ...watcher.inbound })
        return
      }
      this.absorbStep(watcher, raw)
      this.emit(watcher, { kind: 'inbound-step', ...(at !== undefined ? { at } : {}), ...inb })
      return
    }
    const step = this.absorbStep(watcher, raw)
    this.emit(watcher, raw, step)
    if(raw.kind==='text'){
      const spoken=watcher.turnSteps.at(-1)
      if(spoken?.kind==='text')watcher.speech={step:spoken,seq:watcher.seq}
    }
  }

  /** ПЕРЕПРИВЯЗКА посреди хода: появился более свежий транскрипт (свежая сессия
   *  рождает файл на секунды позже pane-busy — привязка на старте хода цепляла
   *  мёртвый файл прошлой сессии). Ход пересобирается с нуля по живому файлу:
   *  накопленное со стало-файла — не этот ход, а прошлый, ему в ходе не место. */
  private rebindMidTurn(watcher: Watcher, path: string): void {
    watcher.reader = this.readerFor(watcher.loc,watcher.runtime,path)
    watcher.attachedMidTurn = false
    if (this.quiet(watcher.peer, watcher.runtime, watcher.reader)) return
    watcher.steps = 0
    watcher.tokens = null
    watcher.turnSteps = []
    watcher.speech = undefined
    watcher.turnByCall = new Map()
    watcher.turnRing = []
    watcher.inbound = null
    watcher.ownerCause = false
    watcher.inboundTries = 0
    // Живой файл начинается со своей сессии — его первая строка и есть граница
    // доверия: конверт старше начала файла принадлежать этому ходу не может.
    watcher.causeFloor = Math.max(transcriptStartedAt(path), this.lastRecordedTurnEnd(watcher.peer))
    this.log('activity.rebind', { peer: watcher.peer, transcript: path })
    // Повторный turn-start того же хода: клиент ПЕРЕСОБИРАЕТ живой блок, а не плодит
    // второй (обработчик turn-start замещает висящий live-блок).
    this.emit(watcher, { kind: 'turn-start', runtime: watcher.runtime, afterId: watcher.turnAfterId })
    this.captureInbound(watcher)
    this.catchUp(watcher, path)
    this.updateSummary(watcher, true)
  }

  /** Достать конверт-причину текущего хода из хвоста транскрипта и, найдя, эмитнуть
   *  событие `inbound` (оно же уедет в replay-кольцо и в durable-ход). Идемпотентно и
   *  ограничено по попыткам: транскрипт может отстать от pane-busy на пару тиков. */
  private captureInbound(watcher: Watcher): void {
    if(watcher.reader?.codex?.dialog)return // already classified in chronological item-id order
    if (watcher.inbound || watcher.ownerCause || watcher.inboundTries >= INBOUND_MAX_TRIES) return
    // Конверт читаем из файла, за которым СЛЕДИМ (ридер), и только если файл живой:
    // у мёртвого файла прошлой сессии на последней границе лежит ПРОШЛЫЙ конверт —
    // так владельцу утёк конверт от 14.07 в сегодняшнем ходе (17.07). Попытки при
    // неживом файле не жжём: гонка «pane busy раньше первого write» разрешается за
    // секунды перепривязкой (tick), и бюджет ретраев должен достаться живому файлу.
    const path = watcher.reader?.path
    if (!path || this.quiet(watcher.peer, watcher.runtime, watcher.reader) || !this.transcriptIsLive(path, watcher.turnStartedAt)) return
    watcher.inboundTries++
    const cursor=watcher.reader?.codex?watcher.reader.position?.():undefined
    const inbound = inboundForCurrentTurn(path, watcher.runtime, watcher.causeFloor > 0 ? watcher.causeFloor : undefined,INBOUND_SCAN_BYTES,cursor)
    if (!inbound) return
    // Своё же сообщение владельца, ушедшее ЧЕРЕЗ ЭТУ консоль, уже стоит в ленте
    // сообщением — конверт показал бы его текст вторым экраном. Подавляем у
    // ИСТОЧНИКА: не в durable-ход, не в SSE, не в вид. Конверты от остальных пиров
    // (и его же из telegram, которых в web-ленте нет) остаются нетронутыми.
    if (isOwnConsoleEnvelope(inbound, this.ownerPersonality)) {
      watcher.ownerCause = true
      watcher.inboundTries = INBOUND_MAX_TRIES // нашли и осознанно подавили — не искать заново
      return
    }
    watcher.inbound = inbound
    this.emit(watcher, { kind: 'inbound', ...inbound })
  }

  private emit(watcher: Watcher, e: DistributiveOmit<ActivityEvent, 'ts' | 'seq' | 'peer' | 'turnId'>, step?: StoredToolStep): void {
    const event = {
      ...e,
      peer: watcher.peer,
      ts: new Date().toISOString(),
      seq: ++watcher.seq,
      // Идентичность хода = id его durable-записи (см. onTurnComplete): живой и
      // записанный ход — ОДНА сущность, клиент дедуплицирует оба пути одним ключом.
      turnId: `${watcher.peer}:${watcher.turnStartedAt}`,
    } as ActivityEvent
    // Bind the emitted event and exactly its own accumulator before callbacks.
    // Never recover an invocation by proximity, tool name or a recycled call id.
    const record=event.kind==='inbound'?watcher.inbound:event.kind==='inbound-step'?watcher.turnSteps.at(-1):step
    if (record) {
      const commitment=createHash('sha256').update(JSON.stringify(event)).digest('hex')
      liveCommitments.set(record,commitment)
      liveCommitments.set(event,commitment)
    }
    watcher.turnRing.push(event)
    if (watcher.turnRing.length > TURN_RING_CAP) watcher.turnRing.splice(0, watcher.turnRing.length - TURN_RING_CAP)
    for (const fn of watcher.subscribers) {
      try {
        fn(event)
      } catch {}
    }
  }

  private tick(watcher: Watcher): void {
    // Reap: no chat subscribers AND the peer has been idle a while → stop watching
    // (the summary scan will re-create the watcher when the peer turns busy again).
    if (
      !watcher.subscribers.size &&
      watcher.idleSince !== null &&
      !watcher.turnActive &&
      Date.now() - watcher.idleSince > 60_000
    ) {
      clearInterval(watcher.timer)
      this.watchers.delete(watcher.peer)
      return
    }

    let busy = runtimeBusy(watcher.peer, watcher.runtime, this.env, watcher.reader?.openWork)
    if(watcher.reader?.codex?.dialog&&(watcher.reader.codex.inTask||watcher.reader.seeded?.()))busy=true
    // A declared runtime flip (e.g. claude → codex) surfaces as a fresher OTHER pane.
    if ((!busy || this.quiet(watcher.peer, watcher.runtime, watcher.reader)) && !watcher.turnActive) {
      const working = this.busyRuntime(watcher.loc, watcher.runtime)
      const rt = working ?? this.activeRuntime(watcher.loc)
      if (rt !== watcher.runtime) {
        this.switchRuntime(watcher, rt)
        busy = runtimeBusy(watcher.peer, rt, this.env, watcher.reader?.openWork)
        // Switched onto a turn already in progress: its first steps are behind the
        // reader's EOF — the mid-turn catch-up must collect them.
        if (working) watcher.attachedMidTurn = true
      }
    }
    // OpenCode journal appears with the first launch: bind as soon as it exists.
    if (!watcher.reader && watcher.runtime === OPENCODE_RUNTIME) {
      const path = sourcePathFor(watcher.loc, watcher.runtime, this.env)
      if (path) watcher.reader = createRichReader(path, watcher.runtime, true, ()=>this.primaryEnabled)
    }
    // /resume can switch epochs on the very same pathname and inode.
    // Refresh the supervisor's byte grant before every poll, even mid-task.
    const dialog=watcher.runtime==='codex'?dialogSource(watcher.peer,watcher.loc.cwd,this.env):undefined
    const prior=watcher.reader?.codex?.dialog
    if(dialog!==undefined||prior){
      if(prior&&dialog&&sameDialog(prior,dialog))Object.assign(prior,dialog)
      else{
        if(watcher.turnActive)this.finish(watcher)
        watcher.reader=dialog?this.dialogReader(dialog):null
        watcher.attachedMidTurn=!!watcher.reader
      }
      if(!dialog||!watcher.reader)return
      this.dialogMarks.set(watcher.peer,dialog.epoch+':'+dialog.observedTo)
      busy=!!watcher.reader.codex?.inTask
      if(!watcher.turnActive)watcher.attachedMidTurn=busy&&!watcher.reader.seeded?.()
    }

    // Materialize the task open at EOF BEFORE polling. Its terminal and
    // the next task may both have arrived since subscribe. Catch-up and
    // the cause scan must stop at that same cursor, not today's file end.
    const initial=watcher.reader?.codex
    if(!watcher.turnActive&&watcher.attachedMidTurn&&initial?.inTask&&watcher.reader&&
       this.transcriptIsLive(watcher.reader.path,Date.now())&&
       !(Date.parse(initial.timestamp??'')<=this.lastRecordedTurnEnd(watcher.peer))&&
       !this.quiet(watcher.peer,watcher.runtime,watcher.reader)){
      this.consume(watcher,[],true,watcher.reader.position?.())
    }

    // A sleeping watcher may have no reader or still point at an earlier
    // session. Bind before deciding whether pane heat is a visible turn.
    if (!dialog&&!watcher.turnActive && busy && (watcher.runtime==='codex'||!watcher.reader || watcher.reader.trace.id)) {
      const path = sourcePathFor(watcher.loc, watcher.runtime, this.env)
      if(!path&&watcher.runtime==='codex')return // no root yet or pending descriptor proof
      if (path && path !== watcher.reader?.path) {
        watcher.reader = this.readerFor(watcher.loc,watcher.runtime,path)
        watcher.attachedMidTurn = true
      }
    }

    // Живой ход обязан смотреть в ЖИВОЙ транскрипт. Свежая сессия рождает новый файл
    // ПОЗЖЕ pane-busy (замер 17.07: старт хода 11:29:21, файл born 11:29:22) — привязка
    // на старте хода цепляла мёртвый файл прошлой сессии и весь ход показывала и
    // записывала вчерашнюю работу. Поэтому каждый тик активного хода: появился более
    // свежий файл → перепривязка с пересборкой хода; файл тот же, но добор был отложен
    // (файл был неживой) → добираем, как только файл ожил.
    if (watcher.turnActive) {
      // Once a root owns a native turn, even another CLI writing the same
      // cwd cannot replace it. Keep probing only for a delayed first write.
      const pinned=watcher.reader?.codex?.inTask&&!watcher.attachedMidTurn
      const livePath = dialog?.path??(pinned?watcher.reader!.path:sourcePathFor(watcher.loc, watcher.runtime, this.env))
      if (livePath && watcher.reader?.path !== livePath) {
        this.rebindMidTurn(watcher, livePath)
      } else if (watcher.attachedMidTurn && livePath && this.transcriptIsLive(livePath, watcher.turnStartedAt)) {
        watcher.attachedMidTurn = false
        this.catchUp(watcher, livePath)
      }
    }

    const active = activeAssessment(this.env, watcher.peer, watcher.runtime)
    const cursor=watcher.reader?.codex?watcher.reader.position?.():undefined
    const events = watcher.reader?.poll(active,true) ?? []
    const codex=watcher.reader?.codex
    if(dialog)busy=!!codex?.inTask
    if(codex&&!watcher.turnActive&&!events.length&&Date.parse(codex.timestamp??'')<=this.lastRecordedTurnEnd(watcher.peer)){
      watcher.attachedMidTurn=false
      busy=false
    }
    if(watcher.reader?.terminal?.()){
      busy=false
      watcher.attachedMidTurn=false
    }
    if (this.quiet(watcher.peer, watcher.runtime, watcher.reader, active ?? null)) {
      // The pane can stay hot throughout an exact resume and after completion.
      // Do not open a synthetic turn, or catch up stale work on the next input.
      busy = false
      watcher.attachedMidTurn = false
    }

    // Polling may observe a terminal and the following task together. Do
    // not let two native turns share a call map, context counter or ledger ID.
    let from=0
    if(watcher.runtime==='codex'){
      for(let i=0;i<events.length;i++){
        if(events[i]!.kind!=='boundary')continue
        if(i>from)this.consume(watcher,events.slice(from,i),false,cursor)
        if(watcher.turnActive)this.finish(watcher)
        watcher.attachedMidTurn=false
        from=i+1
      }
    }
    if(busy||events.length>from)this.consume(watcher,from?events.slice(from):events,true,cursor)
    if (watcher.turnActive && !watcher.inbound) this.captureInbound(watcher)
    if (watcher.turnActive && !busy && (events.length===from||watcher.reader?.terminal?.()))this.finish(watcher)
  }

  private consume(watcher:Watcher,events:RawEvent[],latest:boolean,cursor?:number){
    if (!watcher.turnActive) {
      if(events.length&&events.every(e=>e.kind==='confirm-final'))return
      watcher.turnActive = true
      watcher.turnStartedAt = Math.max(Date.now(),watcher.turnStartedAt+1)
      watcher.steps = 0
      watcher.tokens = null
      watcher.turnRing = []
      // Собираем ход заново + берём якорь: последнее сообщение чата на этот момент.
      // Если своё сообщение ещё не записано (демон не вернул вердикт) — пометим
      // ожидание, noteOwnerMessage переякорит на него, когда запись случится.
      watcher.turnSteps = []
      watcher.speech = undefined
      watcher.turnByCall = new Map()
      watcher.turnAfterId = this.lastMessageId(watcher.peer)
      watcher.awaitingOwnMsg = true
      watcher.inbound = null
      watcher.ownerCause = false
      watcher.inboundTries = 0
      // Опора поиска конверта-причины: живой старт хода ограничен точно (конверт
      // ложится за секунды до pane-busy) + конец последнего записанного хода
      // отсекает причину ПРЕДЫДУЩЕГО хода при быстрой смене ходов. Подключение
      // ПОСРЕДИ хода (рестарт консоли) старта не знает — там только запись; у пира
      // без записей опоры нет вовсе (0 → консервативный поиск по последней границе).
      watcher.causeFloor = watcher.attachedMidTurn
        ? this.lastRecordedTurnEnd(watcher.peer)
        : Math.max(watcher.turnStartedAt - TRANSCRIPT_LIVE_SLACK_MS, this.lastRecordedTurnEnd(watcher.peer))
      // /new rotates the transcript — re-locate at each turn start.
      const path = watcher.runtime==='codex'?watcher.reader?.path:sourcePathFor(watcher.loc, watcher.runtime, this.env)
      if (path && watcher.reader?.path !== path) {
        watcher.reader = this.readerFor(watcher.loc,watcher.runtime,path)
      }
      // Якорь едет ВМЕСТЕ со стартом: только сервер знает его достоверно (стор
      // целиком). Клиент раньше вычислял его сам и при непрогруженной истории
      // получал 0 → живой ход всплывал в НАЧАЛО ленты.
      this.emit(watcher, { kind: 'turn-start', runtime: watcher.runtime, afterId: watcher.turnAfterId })
      // Конверт-причина: почему пир вообще пошёл в ход. Пробуем сразу — при добавлении
      // посреди хода он уже дописан; на живом старте транскрипт может отстать от
      // pane-busy на пару тиков, тогда доберём ниже (captureInbound с ретраями).
      if(latest)this.captureInbound(watcher)
      // Подключились ПОСРЕДИ хода (пир уже работал, когда появился наблюдатель) —
      // дочитываем шаги этого хода из хвоста транскрипта. Без этого блок «Working»
      // стоял бы пустым: ридер начинает с конца файла и всё, что было до нас, не
      // видно (так и выглядел баг у codex-пира: раскрывать нечего). Добор — только
      // из ЖИВОГО файла: у мёртвого файла прошлой сессии после последней границы
      // лежит ПРОШЛЫЙ ход (mrmechanic 17.07). Файл ещё не ожил — флаг остаётся,
      // тик добирёт позже (или перепривяжется к новому файлу и добирёт из него).
      if (watcher.attachedMidTurn && path && this.transcriptIsLive(path, watcher.turnStartedAt)) {
        watcher.attachedMidTurn = false
        this.catchUp(watcher, path,cursor)
      }
      this.updateSummary(watcher, true)
    }

    for (const raw of events) {
      // Реплики агента едут в ленту хода наравне с действиями (запрос владельца
      // 16.07: «ход был, а что написано — нигде»). Прежнее решение «только
      // действия» (15.07) отменено им же: без текста ход без тулов — пустой блок.
      // Конверты маршрутизирует ingest: причина → шапка, mid-turn → шаг, дубль → дроп.
      this.ingest(watcher, raw)
      if (raw.kind === 'tool-result') this.notifySummary()
      if (raw.kind === 'tool') {
        const s = this.summary.get(watcher.peer)
        if (s) {
          s.tool = raw.tool
          if (raw.label !== undefined) s.label = raw.label
          else delete s.label
          this.notifySummary()
        }
      }
    }

  }

  private finish(watcher:Watcher) {
    watcher.turnActive = false
    const endedAt = Math.max(Date.now(),watcher.turnStartedAt)
    const durationMs = endedAt - watcher.turnStartedAt
    this.emit(watcher, {
      kind: 'turn-end',
      ...(watcher.speech?.confirmed ? {finalSeq:watcher.speech.seq} : {}),
      durationMs,
      tokens: watcher.tokens,
      steps: watcher.steps,
    })
    // Завершённый ход — в durable-стор: он и есть история работы, которая должна
    // пережить перезагрузку страницы. Пустые ходы (пир дёрнулся без единого тула)
    // не пишем — они бы засоряли ленту пустыми блоками.
    if (this.onTurnComplete && (watcher.turnSteps.length||watcher.reader?.codex?.dialog&&watcher.inbound)) {
      try {
        this.onTurnComplete({
          id: `${watcher.peer}:${watcher.turnStartedAt}`,
          peer: watcher.peer,
          runtime: watcher.runtime,
          startedAt: watcher.turnStartedAt,
          endedAt,
          durationMs,
          tokens: watcher.tokens,
          afterId: watcher.turnAfterId,
          ...(watcher.inbound ? { inbound: watcher.inbound } : {}),
          mcpIndexed: true, actionsIndexed:true,
          steps: watcher.turnSteps,
        })
      } catch {
        // запись истории не должна ронять движок наблюдения
      }
    }
    this.updateSummary(watcher, false)
  }

  private updateSummary(watcher: Watcher, busy: boolean): void {
    const prev = this.summary.get(watcher.peer)
    this.summary.set(watcher.peer, {
      peer: watcher.peer,
      busy,
      ...(busy ? { since: new Date(watcher.turnStartedAt).toISOString(), runtime: watcher.runtime } : {}),
      ...(busy && prev?.tool ? { tool: prev.tool, ...(prev.label !== undefined ? { label: prev.label } : {}) } : {}),
      ...(watcher.tokens !== null ? { tokens: watcher.tokens } : {}),
    })
    this.notifySummary()
  }

  private notifySummary(): void {
    for (const fn of this.summarySubscribers) {
      try {
        fn()
      } catch {}
    }
  }

  /** Panel scan: cheap pane-age stats over the whole registry; busy peers get a
   *  watcher (so the summary carries their current tool) even with no open chat. */
  private scan(): void {
    let changed = false
    for (const peer of this.listPeers()) {
      if (!this.enabled(peer)) continue
      const watcher = this.watchers.get(peer)
      if (watcher) continue // its own tick maintains the summary
      const loc = locatePeer(peer, this.env)
      if (!loc) continue
      const busy = loc.runtimes.some(rt => runtimeBusy(peer, rt, this.env))
      // An app-server can publish an entire turn without a hot PTY. The
      // watermark wakes a watcher only; PID proof still precedes every read.
      const b=!busy&&loc.runtimes.includes('codex')?readDialog(peer,loc.cwd,this.env,true)?.active:null
      const mark=b?b.epoch+':'+b.observedTo:null
      if (busy||mark&&mark!==this.dialogMarks.get(peer)) {
        if(mark)this.dialogMarks.set(peer,mark)
        this.ensureWatcher(peer,mark?'codex':undefined) // its first tick emits turn-start + summary
        changed = true
      } else if (this.summary.get(peer)?.busy) {
        this.summary.set(peer, { peer, busy: false })
        changed = true
      }
    }
    if (this.scanLongTurns()||changed) this.notifySummary()
  }
}
