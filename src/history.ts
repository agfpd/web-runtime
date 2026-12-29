// Durable chat history — the JSONL append log that turns the MVP's in-memory ring
// into a real product surface: history survives console restarts, and the recorded
// messages double as the ATTACHMENT ALLOWLIST for GET /api/file/<id>/<idx> (the
// download endpoint serves ONLY paths that arrived inside recorded messages — the
// console must never become an arbitrary file-read oracle, even behind Access).
//
// Layout: <IAPEER_ROOT>/runtimes/web/history/messages.jsonl — one ConsoleMessage per
// line, 0600 file / 0700 dirs (same privacy class as the telegram inbox). Rotation is
// size-based copy-rename: messages.jsonl → messages.jsonl.1 (one predecessor kept).
// On load the store reads the predecessor tail too, so rotation does not amputate the
// visible history or the allowlist after a restart.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'fs'
import { dirname, join } from 'path'
import { RUNTIME } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'
import type { ConsoleMessage } from './server.ts'

/** How many messages (tail) the store keeps in memory for queries. Bounded so a
 *  long-lived console cannot grow without limit; the JSONL on disk keeps more. */
export const HISTORY_MEMORY_MAX = 5000

/** Rotate the append log past this size (predecessor kept as .1). */
export const HISTORY_ROTATE_BYTES = 32 * 1024 * 1024

export function historyFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'runtimes', RUNTIME, 'history', 'messages.jsonl')
}

export function turnsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'runtimes', RUNTIME, 'history', 'turns.jsonl')
}

function parseLines(raw: string): ConsoleMessage[] {
  const out: ConsoleMessage[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const obj = JSON.parse(trimmed) as ConsoleMessage
      if (obj && typeof obj === 'object' && typeof obj.id === 'number' && typeof obj.text === 'string') {
        out.push(obj)
      }
    } catch {
      // A torn tail line (crash mid-append) is expected once per crash — skip it.
    }
  }
  return out
}

export interface HistoryQuery {
  peer?: string
  limit?: number
  /** Return only messages with id strictly below this (scroll-up pagination). */
  before?: number
}

/** Append-log backed message store. `load()` once at boot; `append()` per message
 *  (the MessageHub calls it via its persist hook). */
export class HistoryStore {
  private separateTail=false
  private messages: ConsoleMessage[] = []
  private byId = new Map<number, ConsoleMessage>()
  lastId = 0

  constructor(
    private file: string,
    private rotateBytes = HISTORY_ROTATE_BYTES,
    private memoryMax = HISTORY_MEMORY_MAX,
  ) {}

  /** Read the predecessor (if any) + current log, keep the in-memory tail. Returns
   *  the number of messages loaded. Never throws on a corrupt line. */
  load(): number {
    const chunks: ConsoleMessage[] = []
    for (const path of [`${this.file}.1`, this.file]) {
      if (!existsSync(path)) continue
      try {
        const raw=readFileSync(path,'utf8')
        if(path===this.file)this.separateTail=!!raw&&!raw.endsWith('\n')
        chunks.push(...parseLines(raw))
      } catch {
        // Unreadable predecessor must not kill the console boot.
      }
    }
    chunks.sort((a, b) => a.id - b.id)
    this.messages = chunks.slice(-this.memoryMax)
    this.byId = new Map(this.messages.map(m => [m.id, m]))
    this.lastId = chunks.length ? chunks[chunks.length - 1].id : 0
    return this.messages.length
  }

  append(m: ConsoleMessage, durable=false): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      if (existsSync(this.file) && statSync(this.file).size >= this.rotateBytes) {
        rmSync(`${this.file}.1`, { force: true })
        renameSync(this.file, `${this.file}.1`)
      }
      appendFileSync(this.file, (this.separateTail?'\n':'')+JSON.stringify(m)+'\n', { mode: 0o600, flush:durable })
      this.separateTail=false
    } catch (err) {
      this.separateTail=true
      if(durable)throw err
      // Persistence is best-effort per message: a full disk must not break live chat.
      // The in-memory copy stays authoritative for this process's lifetime.
    }
    this.messages.push(m)
    this.byId.set(m.id, m)
    if (this.messages.length > this.memoryMax) {
      const dropped = this.messages.splice(0, this.messages.length - this.memoryMax)
      for (const d of dropped) this.byId.delete(d.id)
    }
    if (m.id > this.lastId) this.lastId = m.id
  }

  get(id: number): ConsoleMessage | undefined {
    return this.byId.get(id)
  }

  // Same 40 durable rows as an initial scoped open, newest first.
  previewRows(allowed:Set<string>){
    const pages=new Map<string,ConsoleMessage[]>()
    for(let i=this.messages.length-1;i>=0;i--){
      const m=this.messages[i]!
      if(!allowed.has(m.peer))continue
      let page=pages.get(m.peer)
      if(!page){
        if(pages.size>=128)continue
        pages.set(m.peer,page=[])
      }
      if(page.length<40)page.push(m)
    }
    return pages
  }

  query(q: HistoryQuery = {}): ConsoleMessage[] {
    const limit = Math.max(1, Math.min(1000, q.limit ?? 300))
    const filtered = this.messages.filter(
      m => (q.peer === undefined || m.peer === q.peer) && (q.before === undefined || m.id < q.before),
    )
    return filtered.slice(-limit)
  }

  /** Strictly ascending recovery, independent of other peers' traffic. */
  after(peer: string, id: number, limit: number): ConsoleMessage[] {
    const rows: ConsoleMessage[] = []
    for (const m of this.messages) {
      if (m.peer === peer && m.id > id) rows.push(m)
      if (rows.length >= limit) break
    }
    return rows
  }

  size(): number {
    return this.messages.length
  }
}

// ── ходы работы (правка владельца: история ходов переживает перезагрузку) ──────
//
// Ход собирается ДВИЖКОМ на сервере (единый источник истины) и по завершении
// дописывается сюда — тогда после Cmd+R лента восстанавливается вместе с блоками
// работы, а не только с сообщениями. Живой ход не пишется: он доезжает по SSE.
// Тела шагов уже ограничены капом события (32КБ); дополнительно ограничиваем
// СУММУ тел на ход, чтобы одна строка JSONL не разрослась в мегабайты.

/** Шаг-инструмент. `kind` отсутствует у записей ДО 0.16.0 — читаем их как 'tool'
 *  (durable-формат обязан переживать смену схемы: на диске лежит история). */
export interface StoredToolStep {
  /** Private primary-event commitment. Never projected to either client. */
  sourceHash?: string
  webAction?: string
  actionName?: string
  appName?: string
  actionKinds?: string[]
  caption?: true
  mcpServer?: string
  mcpTool?: string
  /** Full native result commitment even when the ledger only holds a prefix. */
  resultHash?: string
  /** Multiple requests or results shared one call id. Never guess a pairing. */
  ambiguousCall?: true
  kind?: 'tool'
  /** ИСТИННОЕ время шага (мс) из строки транскрипта. Лента строится по времени:
   *  «вся история последовательна» — инвариант владельца. Отсутствует у записей до
   *  0.17.0 → читатель откатывается на startedAt хода (порядок внутри хода цел). */
  at?: number
  tool: string
  /** Atomic native completion, not inferred from script text or stdout. */
  outcome?: 'accepted' | 'queued' | 'pending' | 'failed' | 'unknown' | 'finished'
  outbound?: boolean
  label?: string
  input?: string
  inputTruncated?: boolean
  output?: string
  outputTruncated?: boolean
  isError?: boolean
}

/** Реплика агента между инструментами — «комментарий» в терминах владельца.
 *  Прежде движок их ронял (решение «только действия», 15.07), и ход без тулов
 *  выглядел пустым блоком: работа была, а что сказано — нигде. */
export interface StoredComment {
  kind: 'text'
  /** Explicit native role, not inferred from text, position or lack of tools.
   * Older ledgers and providers can legitimately have no role. */
  phase?: 'commentary' | 'final_answer' | 'helper'
  /** Истинное время реплики — см. StoredToolStep.at. */
  at?: number
  text: string
  textTruncated?: boolean
}

/** Входящий IAP, прилетевший ПОСРЕДИ хода (не породивший его — та причина лежит в
 *  `StoredTurn.inbound`): ответ другого пира на send_to_peer, доставленный mid-turn.
 *  Без этого шага владелец видел ПОЛОВИНУ переписки: «вижу что ты написал доку, но
 *  не вижу что он тебе написал — должно быть всё видно в истории» (17.07). Поля —
 *  те же и так же вербатим, что у конверта-причины (см. StoredInbound). */
export interface StoredInboundStep extends StoredInbound {
  kind: 'inbound'
  /** Истинное время прибытия (мс) из строки-носителя транскрипта. */
  at?: number
}

export type StoredStep = StoredToolStep | StoredComment | StoredInboundStep

export function isComment(s: StoredStep): s is StoredComment {
  return s.kind === 'text'
}

export function isInboundStep(s: StoredStep): s is StoredInboundStep {
  return s.kind === 'inbound'
}

/** Входящий IAP-конверт, породивший ход — ПРИЧИНА работы (шаги показывают ЧТО пир
 *  делал, конверт — почему он вообще пошёл в ход). Поля лежат ВЕРБАТИМ, как в
 *  транскрипте: `sentAt` — это атрибут `ts` конверта как есть (компактное локальное
 *  время ядра: «10:41:19» в тот же день, «2026-07-13 01:23:45» иначе). Переформатировать
 *  его НЕЛЬЗЯ — префикс даты ядро ставит ровно затем, чтобы залежавшееся в очереди
 *  сообщение не притворилось свежим (доки 10); свой парс/рендер этот сигнал бы стёр. */
export interface StoredInbound {
  /** Native input identity; not a delivery proof or a public field. */
  inputKey?: string
  /** Millisecond receipt instant, independent of a compact dispatch stamp. */
  at?: number
  from: string
  fromRuntime: string
  fromIntelligence?: string
  /** Атрибут `ts` конверта, вербатим. Отсутствует у легаси-конвертов без `ts`. */
  sentAt?: string
  topic?: string
  body: string
  bodyTruncated?: boolean
  attachments?: string[]
}

/** Конверт-причина, дублирующий то, что консоль УЖЕ показывает первоклассным
 *  сообщением: владелец написал пиру ЧЕРЕЗ ЭТУ консоль (`from` = владелец И
 *  `fromRuntime` = наш рантайм). Тело такого конверта — второй экземпляр текста,
 *  стоящего абзацем выше; владелец: «когда я пишу, вижу своё же сообщение — два раза».
 *
 *  Ключевая тонкость — сверять НЕ ТОЛЬКО `from`: то же сообщение из telegram в
 *  web-ленте отсутствует вовсе, и там конверт несёт смысл. На живом хосте у boris'а
 *  в транскриптах 57 конвертов от arthur/telegram против 29 от arthur/web — фильтр
 *  по одному `from` погасил бы первые 57 вместе со вторыми. */
export function isOwnConsoleEnvelope(inbound: StoredInbound | undefined, owner: string): boolean {
  return !!inbound && !!owner && inbound.from === owner && inbound.fromRuntime === RUNTIME
}

export interface StoredTurn {
  /** Native names were captured on ingest, including negative results. */
  mcpIndexed?: true
  actionsIndexed?: true
  /** Стабильный id хода: `<peer>:<startedAt>` — переживает перезагрузку. */
  id: string
  peer: string
  runtime: string
  startedAt: number
  endedAt: number
  durationMs: number
  tokens: number | null
  /** id сообщения консоли, на которое отвечает ход — его якорь в хронологии. */
  afterId: number
  /** Входящий конверт, породивший ход — от кого/рантайм/ts/topic/тело. Отсутствует,
   *  когда ход начат не по IAP (владелец написал сам, /new, добор посреди хода). */
  inbound?: StoredInbound
  steps: StoredStep[]
  /** Тела шагов подрезаны ради размера записи (сами шаги сохранены). */
  bodiesTrimmed?: boolean
}

/** Потолок суммы тел на один ход. Свыше — тела сбрасываются (имя+цель остаются). */
export const TURN_BODIES_BUDGET = Number(process.env.WEB_RUNTIME_TURN_BODIES_BUDGET ?? '') || 512 * 1024
export const TURNS_ROTATE_BYTES = 64 * 1024 * 1024
export const TURNS_MEMORY_MAX = 2000

// Exact live invocation commitment. Process-local like the disclosure key;
// no persistence, no public field, no copy of the original request.
export const liveCommitments = new WeakMap<object,string>()

/** Ужать ход до бюджета: тела режем с САМЫХ СТАРЫХ шагов — свежие интереснее. */
export function trimTurnBodies(turn: StoredTurn, budget = TURN_BODIES_BUDGET): StoredTurn {
  const size = (s: StoredStep): number =>
    isComment(s) || isInboundStep(s) ? 0 : (s.input?.length ?? 0) + (s.output?.length ?? 0)
  let total = 0
  for (const s of turn.steps) total += size(s)
  if (total <= budget) return turn
  const steps: StoredStep[] = turn.steps.map(s => {
    const copy = { ...s }
    const ref = liveCommitments.get(s)
    if (ref) liveCommitments.set(copy,ref)
    return copy
  })
  for (const s of steps) {
    if (total <= budget) break
    // Реплики агента и mid-turn конверты не режем: они малы (тело конверта ≤16КБ
    // по MESSAGE_LIMIT ядра) — в отличие от тел тулов, восстановимых из транскрипта.
    if (isComment(s) || isInboundStep(s)) continue
    total -= size(s)
    delete s.input
    delete s.output
    delete s.inputTruncated
    delete s.outputTruncated
  }
  return { ...turn, steps, bodiesTrimmed: true }
}

export interface TurnQuery {
  peer?: string
  /** Отдавать только ходы, начавшиеся не раньше этого момента (сессионный вид). */
  since?: number
  /** Scroll-up cursor: turns strictly earlier than this start time. */
  before?: number
  /** Stable tie-breaker for turns starting in the same millisecond. */
  beforeId?: string
  limit?: number
}

export class TurnStore {
  private turns: StoredTurn[] = []
  // Opaque process-local revision, not a fingerprint of any turn body.
  private changes = new Map<string,number>()
  private revision=0
  version(peer:string){return this.changes.get(peer)??0}
  retainedTurns():readonly StoredTurn[]{return this.turns}

  constructor(
    private file: string,
    private rotateBytes = TURNS_ROTATE_BYTES,
    private memoryMax = TURNS_MEMORY_MAX,
  ) {}

  load(): number {
    const chunks: StoredTurn[] = []
    for (const path of [`${this.file}.1`, this.file]) {
      if (!existsSync(path)) continue
      try {
        for (const line of readFileSync(path, 'utf8').split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const obj = JSON.parse(trimmed) as StoredTurn
            if (obj && typeof obj.id === 'string' && Array.isArray(obj.steps)) chunks.push(obj)
          } catch {
            // порванный хвост после падения — пропускаем строку, не весь файл
          }
        }
      } catch {}
    }
    chunks.sort((a, b) => a.startedAt - b.startedAt)
    this.turns = chunks.slice(-this.memoryMax)
    this.changes.clear()
    for(const t of this.turns)this.changes.set(t.peer,++this.revision)
    return this.turns.length
  }

  append(turn: StoredTurn): void {
    const bounded = trimTurnBodies(turn)
    this.turns.push(bounded)
    this.changes.set(turn.peer,++this.revision)
    if(this.turns.length>this.memoryMax){
      const removed=this.turns.splice(0,this.turns.length-this.memoryMax)
      for(const row of removed){
        if(this.turns.some(t=>t.peer===row.peer))this.changes.set(row.peer,++this.revision)
        else this.changes.delete(row.peer)
      }
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      if (existsSync(this.file) && statSync(this.file).size >= this.rotateBytes) {
        rmSync(`${this.file}.1`, { force: true })
        renameSync(this.file, `${this.file}.1`)
      }
      appendFileSync(this.file, `${JSON.stringify(bounded)}\n`, { mode: 0o600 })
    } catch {
      // запись хода — best-effort: диск не должен ломать живой чат
    }
  }

  getTurn(peer: string, id: string): StoredTurn | undefined {
    return this.turns.find(t => t.peer === peer && t.id === id)
  }

  query(q: TurnQuery = {}): StoredTurn[] {
    const limit = Math.max(1, Math.min(500, q.limit ?? 200))
    return this.turns
      .filter(t => (q.peer === undefined || t.peer === q.peer) && (q.since === undefined || t.startedAt >= q.since)
        && (q.before === undefined || t.startedAt < q.before
          || (t.startedAt === q.before && q.beforeId !== undefined && t.id < q.beforeId)))
      .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(-limit)
  }

  size(): number {
    return this.turns.length
  }
}
