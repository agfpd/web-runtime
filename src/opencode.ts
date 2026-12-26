import {externalType} from './external.ts'
import {identifier} from './mcp.ts'
import {directMcp} from './mcp.ts'
import {candidate,type Confirmation} from './answer.ts'
// OpenCode source for the activity engine — CONSUMER of the core-owned
// observability ABI (iapeer docs/20-opencode.md, «Observability ABI»):
//
//   <private_dir>/events.jsonl — append-only journal, one line
//     {schema:1, seq, time, identity, launchID, sessionID, type, properties, nativeID};
//     native OpenCode bus events pass through UNCHANGED (+ core runtime.ready/stopped).
//   <private_dir>/state.json — atomic
//     {schema:1, …, sessionID, lastEventSeq, lastActivityMs, status, error?}.
//
// The core is the single producer. We never read the native SQLite DB and never
// open a second SDK client. Contract obligations implemented here:
//   • dedup by `seq` (monotonic across restarts and rotations);
//   • rotation (core ≥ 0.4.169): events.jsonl → .1 … .4 at 8 MiB; history reads
//     .4 … .1 then the live file, the tail reader follows the inode (activity.ts);
//   • upsert native parts by id (bootstrap snapshots can repeat ids) — every part
//     is EMITTED at most once per stage (tool start, tool result, final text);
//   • busy comes from state.status, never from the pane-log mtime;
//   • `session.status idle` alone does not end a turn while an assistant message is
//     still open or a tool part is not terminal (bounded by a grace window).
// Native part shapes: OpenCode v1.19.3 packages/schema/src/v1/session.ts.

import { closeSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { isAbsolute, join } from 'path'
import { AssessmentTrace } from './assessment.ts'
import { isSessionTransitionCommand } from './sessionTransitionGesture.ts'
import type { StoredInbound } from './history.ts'

export const OPENCODE_RUNTIME = 'opencode'
export const OPENCODE_SCHEMA = 1
function externalPart(part:any){
  return externalType(part.type)&&part.state&&typeof part.state==='object'&&
        (part.type==='tool'||typeof part.callID==='string'&&(/(?:^|[-_.])(?:tool|action|invocation)$/.test(part.type)||typeof part.tool==='string'))
}

export type OpencodeStatus = 'starting' | 'idle' | 'busy' | 'approval' | 'error' | 'stopped'

export interface OpencodeState {
  schema: 1
  identity?: string
  sessionID: string | null
  launchID?: string
  startedAt?: number
  lastEventSeq: number
  lastActivityMs: number
  status: OpencodeStatus
  error?: string
}

const STATUSES = new Set<OpencodeStatus>(['starting', 'idle', 'busy', 'approval', 'error', 'stopped'])

// The private dir is ANSWERED BY THE CORE, never derived from the root (docs/15
// runtimes[].private_dir, docs/20): the console is an observer the core does not
// launch, so it learns the path from the fleet snapshot. No field → no dir → the
// endpoint is not observed. The map is replaced wholesale by each good snapshot, so
// a dir the core stops answering disappears; a failed fetch keeps the last answer.
let privateDirs = new Map<string, string>()

/** Feed a /fleet/v1/snapshot body (parsed). Returns true if it was a usable snapshot. */
export function noteFleetSnapshot(snapshot: unknown): boolean {
  const peers = (snapshot as { peers?: unknown } | null)?.peers
  if (!Array.isArray(peers)) return false
  const next = new Map<string, string>()
  for (const peer of peers) {
    const personality = (peer as { personality?: unknown })?.personality
    const runtimes = (peer as { runtimes?: unknown })?.runtimes
    if (typeof personality !== 'string' || !Array.isArray(runtimes)) continue
    for (const rt of runtimes) {
      const r = rt as { runtime?: unknown; private_dir?: unknown }
      if (r?.runtime === OPENCODE_RUNTIME && typeof r.private_dir === 'string' && isAbsolute(r.private_dir)) {
        next.set(personality, r.private_dir)
      }
    }
  }
  privateDirs = next
  return true
}

/** The core-answered OpenCode private dir of a peer, or null (not observed). */
export function opencodeDir(personality: string): string | null {
  return privateDirs.get(personality) ?? null
}

export function opencodeJournalPath(personality: string): string | null {
  const dir = opencodeDir(personality)
  return dir ? join(dir, 'events.jsonl') : null
}

/** state.json → typed state, or null (absent / torn / foreign schema). A foreign
 *  schema is NOT guessed at: an unknown producer is reported as no state. */
export function readOpencodeState(personality: string): OpencodeState | null {
  const dir = opencodeDir(personality)
  if (!dir) return null
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Record<string, unknown>
    if (raw.schema !== OPENCODE_SCHEMA) return null
    if (typeof raw.status !== 'string' || !STATUSES.has(raw.status as OpencodeStatus)) return null
    return {
      schema: 1,
      ...(typeof raw.identity === 'string' ? { identity: raw.identity } : {}),
      sessionID: typeof raw.sessionID === 'string' ? raw.sessionID : null,
      ...(typeof raw.launchID === 'string' ? { launchID: raw.launchID } : {}),
      ...(typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {}),
      lastEventSeq: typeof raw.lastEventSeq === 'number' ? raw.lastEventSeq : 0,
      lastActivityMs: typeof raw.lastActivityMs === 'number' ? raw.lastActivityMs : 0,
      status: raw.status as OpencodeStatus,
      ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    }
  } catch {
    return null
  }
}

/** Producer status that means «the peer is working on a turn». `approval` is work
 *  blocked on the owner, still inside the turn. `starting` is process launch, not a
 *  turn; `error`/`stopped` are terminal for the turn. */
export function opencodeStatusBusy(status: OpencodeStatus | undefined): boolean {
  return status === 'busy' || status === 'approval'
}

// ── journal reduction ──────────────────────────────────────────────────────────

/** Same shape as activity.ts RawEvent (kept structural to avoid an import cycle). */
export type OpencodeRawEvent =
  | { kind: 'tool'; at?: number; callId?: string; tool: string; actionName?:string; label?: string; input?: string; inputTruncated?: boolean }
  | { kind: 'tool-result'; at?: number; callId?: string; output?: string; outputTruncated?: boolean; isError?: boolean }
  | { kind: 'thinking'; at?: number; chars?: number }
  | { kind: 'text'; at?: number; text: string; textTruncated?: boolean }
  | Confirmation
  | { kind: 'tokens'; at?: number; tokens: number }
  | { kind: 'inbound-step'; at?: number; boundary?: boolean; [k: string]: unknown }
  /** Turn boundary without an IAP envelope (owner typed into the attached TUI). */
  | { kind: 'boundary'; at?: number; assessment?: boolean }

export interface OpencodeReducerDeps {
  capBody: (v: string) => { text: string; truncated: boolean }
  inboundFromNativeInput: (text: string) => StoredInbound | undefined
  shortToolName: (name: string) => string
}

interface PartSeen {
  tool?: boolean
  hiddenTool?: boolean
  result?: boolean
  text?: boolean
  thinking?: boolean
  user?: boolean
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function base(path: string): string {
  const i = path.replace(/\/+$/, '').lastIndexOf('/')
  return i >= 0 ? path.slice(i + 1) : path
}

/** Header label for a native OpenCode tool (lower-case native names, camelCase
 *  input keys). MCP tools arrive as `<server>_<tool>`. */
export function opencodeToolLabel(tool: string, input: unknown, title?: string): string | undefined {
  const inp = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
  if (tool === 'bash') {
    const desc = str(inp.description)
    if (desc) return oneLine(desc)
    const cmd = str(inp.command)
    return cmd ? oneLine(cmd.trim().split(/\s+/)[0] ?? '') : undefined
  }
  const fp = str(inp.filePath) ?? str(inp.file_path) ?? str(inp.path)
  if (fp && (tool === 'read' || tool === 'edit' || tool === 'write' || tool === 'patch' || tool === 'list')) return oneLine(base(fp))
  if (tool.endsWith('send_to_peer')) return str(inp.personality)
  if (tool === 'task') return str(inp.subagent_type) ?? str(inp.description)
  if (tool === 'webfetch') return str(inp.url)
  const generic = str(inp.query) ?? str(inp.pattern) ?? str(inp.description) ?? (fp ? base(fp) : undefined) ?? str(title)
  return generic ? oneLine(generic) : undefined
}

/** Stateful reducer: journal lines (parsed) → console step events. One instance
 *  per reader; it must see the journal in order. */
export class OpencodeReducer {
  lastSeq = 0
  private parents = new Map<string, string>()
  private roles = new Map<string, 'user' | 'assistant'>()
  private seen = new Map<string, PartSeen>()
  /** User parts that arrived before their message's role was known. */
  private pendingUser = new Map<string, { part: Record<string, any>; at?: number }[]>()
  /** Assistant messages without time.completed and non-terminal tool parts: work
   *  that is still in flight although the session may already report idle. */
  private openMessages = new Set<string>()
  private openTools = new Set<string>()
  private lastTokens = 0
  private speech?: {id:string; session:string; digest:string}
  /** Assistant messages that are a context compaction (native summary), not a reply. */
  private compactions = new Set<string>()
  private compactShown = false
  /** Error bodies already shown in the current turn: the same native failure comes
   *  as message.updated(info.error) AND session.error — render it once. Reset at
   *  each new user message (a new turn may legitimately fail the same way). */
  private errorsThisTurn = new Set<string>()
  /** Session id of the latest line — consumers scope history by it. */
  sessionID: string | null = null
  readonly trace = new AssessmentTrace()

  constructor(private deps: OpencodeReducerDeps) {}

  /** In-flight work the producer may still report after `session.status idle`. */
  hasOpenWork(): boolean {
    return this.openMessages.size > 0 || this.openTools.size > 0
  }

  /** A process death leaves incomplete native records forever: forget them so the
   *  stale snapshot cannot hold a turn open. */
  private closeAllOpen(): void {
    this.speech=undefined
    this.openMessages.clear()
    this.openTools.clear()
  }

  // The reducer also tracks lifecycle markers. Those are not external
  // actions. Select by producer envelope, not by the name of a real tool.
  visible(obj:any):OpencodeRawEvent[]{
    const events=this.reduce(obj)
    const part=obj?.type==='message.part.updated'?obj.properties?.part:null
    if(part?.state&&part.type!=='text')return events
    return events.filter(e=>e.kind!=='tool'&&e.kind!=='tool-result')
  }

  reduce(obj: unknown): OpencodeRawEvent[] {
    const line = obj as Record<string, any> | null
    if (!line || line.schema !== OPENCODE_SCHEMA || typeof line.seq !== 'number') return []
    if (line.seq <= this.lastSeq) return [] // replay / re-read: dedup by seq
    this.lastSeq = line.seq
    if (typeof line.sessionID === 'string') this.sessionID = line.sessionID
    this.trace.bind(line.sessionID)
    const at = typeof line.time === 'number' ? line.time : undefined
    const p = (line.properties ?? {}) as Record<string, any>
    if (line.type === 'message.updated' && p.info?.role === 'assistant') {
      // A role announcement can precede its parent's text. Resolve ancestry
      // again on each part instead of freezing an early classification.
      if (typeof p.info.parentID === 'string') this.parents.set(p.info.id, p.info.parentID)
      if (this.trace.suppress(this.parents.get(p.info.id) ?? p.info.id)) {
        this.roles.set(p.info.id, 'assistant')
        this.pendingUser.delete(p.info.id)
        return []
      }
    } else if (line.type === 'message.part.updated') {
      const part = p.part
      // Text may precede its role announcement. Let onPart buffer it.
      if ((part?.type !== 'text' || this.roles.get(part?.messageID) === 'assistant') &&
          this.trace.suppress(this.parents.get(part?.messageID) ?? part?.messageID)) return []
    } else if (line.type !== 'message.updated' && line.type !== 'runtime.ready' && line.type !== 'runtime.stopped' &&
               this.trace.suppress(this.parents.get(p.messageID) ?? p.messageID)) return []
    switch (line.type) {
      case 'message.updated':
        return this.onMessage(p.info, at)
      case 'message.part.updated':
        return this.onPart(p.part, at)
      case 'session.error':
        return this.onSessionError(p.error, at)
      case 'permission.asked':
        return this.onPermissionAsked(p, at)
      case 'permission.replied':
        return this.onPermissionReplied(p, at)
      case 'session.compacted': {
        // Fallback when the summary part was not seen (e.g. read window cut it).
        if (this.compactShown) {
          this.compactShown = false
          return []
        }
        return this.compactStep(`compact:seq${line.seq}`, '', at)
      }
      case 'runtime.stopped':
      case 'runtime.ready':
        this.closeAllOpen()
        return []
      default:
        return [] // deltas, status, session.updated, plugin noise: not steps
    }
  }

  private seenOf(id: string): PartSeen {
    let s = this.seen.get(id)
    if (!s) {
      s = {}
      this.seen.set(id, s)
    }
    return s
  }

  private onMessage(info: any, at?: number): OpencodeRawEvent[] {
    if (!info || typeof info.id !== 'string') return []
    const out: OpencodeRawEvent[] = []
    if (info.role === 'user' || info.role === 'assistant') {
      const known = this.roles.has(info.id)
      this.roles.set(info.id, info.role)
      if (!known && info.role === 'user') {
        for (const pend of this.pendingUser.get(info.id) ?? []) out.push(...this.onPart(pend.part, pend.at))
        this.pendingUser.delete(info.id)
      } else this.pendingUser.delete(info.id)
    }
    if (info.role === 'assistant') {
      if (info.summary === true || info.mode === 'compaction' || info.agent === 'compaction') this.compactions.add(info.id)
      if (info.time && typeof info.time.completed === 'number') {
        this.openMessages.delete(info.id)
        const speech=this.speech
        if(speech&&speech.id===info.id&&speech.session===this.sessionID){
          this.speech=undefined
          if(info.finish==='stop'&&!info.error&&!this.compactions.has(info.id))
            out.push({kind:'confirm-final',at,digest:speech.digest})
        }
      } else this.openMessages.add(info.id)
      const t = info.tokens
      if (t && typeof t === 'object') {
        const n = (v: unknown): number => (typeof v === 'number' && v > 0 ? v : 0)
        const total = n(t.input) + n(t.cache?.read) + n(t.cache?.write)
        if (total > 0 && total !== this.lastTokens) {
          this.lastTokens = total
          out.push({ kind: 'tokens', ...(at !== undefined ? { at } : {}), tokens: total })
        }
      }
      if (info.error && !this.seenOf(`${info.id}#error`).result) {
        this.seenOf(`${info.id}#error`).result = true
        out.push(...this.errorStep(`${info.id}#error`, info.error, at))
      }
    }
    return out
  }

  private onPart(part: any, at?: number): OpencodeRawEvent[] {
    if (!part || typeof part.id !== 'string' || typeof part.messageID !== 'string') return []
    const role = this.roles.get(part.messageID)
    if (!role) {
      // Role unknown yet (part before its message.updated): hold user-candidate text.
      if (part.type === 'text') {
        const list = this.pendingUser.get(part.messageID) ?? []
        list.push({ part, ...(at !== undefined ? { at } : {}) })
        this.pendingUser.set(part.messageID, list)
      } else if (externalPart(part) || part.type === 'reasoning') {
        // Only assistants produce these — infer the role.
        this.roles.set(part.messageID, 'assistant')
        return this.onPart(part, at)
      }
      return []
    }
    const seen = this.seenOf(part.id)
    const stamp = at !== undefined ? { at } : {}
    if (role === 'user') {
      if (part.type !== 'text' || part.synthetic || part.ignored || seen.user) return []
      if (typeof part.text !== 'string') return []
      seen.user = true
      this.speech=undefined
      this.errorsThisTurn.clear()
      this.trace.input(part.text, at, part.messageID)
      if (this.trace.id) return [{ kind: 'boundary', assessment: true, ...stamp }]
      const inbound = this.deps.inboundFromNativeInput(part.text)
      if (inbound) return [{ kind: 'inbound-step', boundary: true, ...stamp, ...inbound }]
      return [{ kind: 'boundary', ...stamp }]
    }
    if (this.compactions.has(part.messageID)) {
      // Claude parity: a compaction summary is not the agent's reply (Claude's
      // isCompactSummary is excluded). One folded «compact» step carries it.
      if (part.type !== 'text' || seen.text || !part.time || typeof part.time.end !== 'number') return []
      seen.text = true
      this.compactShown = true
      return this.compactStep(`compact:${part.messageID}`, typeof part.text === 'string' ? part.text : '', at)
    }
    if (part.type === 'text') {
      if (seen.text || part.synthetic || part.ignored) return []
      if (!part.time || typeof part.time.end !== 'number') return [] // still streaming
      if (typeof part.text !== 'string' || !part.text.trim()) return []
      seen.text = true
      const capped = this.deps.capBody(part.text)
      const step={kind:'text' as const,...stamp,text:capped.text,...(capped.truncated?{textTruncated:true}:{})}
      const digest=candidate(step)
      this.speech=digest&&this.sessionID?{id:part.messageID,session:this.sessionID,digest}:undefined
      return [step]
    }
    if (part.type === 'reasoning') {
      if (seen.thinking || !part.time || typeof part.time.end !== 'number') return []
      seen.thinking = true
      return [{ kind: 'thinking', ...stamp, ...(typeof part.text === 'string' ? { chars: part.text.length } : {}) }]
    }
    if (externalPart(part)) {
      return this.onTool(typeof part.tool==='string'?part:{...part,tool:part.type}, seen, at)
    }
    return []
  }

  private onTool(part: any, seen: PartSeen, at?: number): OpencodeRawEvent[] {
    const st = part.state as Record<string, any>
    const callId = typeof part.callID === 'string' ? part.callID : part.id
    const terminal = st.status === 'completed' || st.status === 'error'
    if (terminal) this.openTools.delete(part.id)
    else this.openTools.add(part.id)
    // `pending` carries a still-streaming raw input: wait for running/terminal.
    if (st.status === 'pending') return []
    if (!seen.tool && part.tool === 'bash' && isSessionTransitionCommand(st.input?.command)) seen.hiddenTool = true
    // Future snapshots (including terminal results) are the same tool part.
    if (seen.hiddenTool) return []
    const out: OpencodeRawEvent[] = []
    const stamp = at !== undefined ? { at } : {}
    if (!seen.tool) {
      seen.tool = true
      const startAt = typeof st.time?.start === 'number' ? st.time.start : at
      const input = st.input && typeof st.input === 'object' && Object.keys(st.input).length
        ? this.deps.capBody(JSON.stringify(st.input, null, 1))
        : undefined
      const label = opencodeToolLabel(part.tool, st.input, typeof st.title === 'string' ? st.title : undefined)
      out.push({
        kind: 'tool',
        ...(startAt !== undefined ? { at: startAt } : {}),
        callId,
        tool: part.type==='tool'?this.deps.shortToolName(part.tool):'Action',
        ...(part.type!=='tool'&&identifier(part.tool)?{actionName:part.tool}:{}),
        ...directMcp(part.tool),
        ...(label !== undefined ? { label } : {}),
        ...(input ? { input: input.text, ...(input.truncated ? { inputTruncated: true } : {}) } : {}),
      })
    }
    if (terminal && !seen.result) {
      seen.result = true
      const isError = st.status === 'error'
      const body = isError ? String(st.error ?? '') : typeof st.output === 'string' ? st.output : ''
      const capped = this.deps.capBody(body)
      out.push({
        kind: 'tool-result',
        ...stamp,
        callId,
        output: capped.text,
        ...(capped.truncated ? { outputTruncated: true } : {}),
        ...(isError ? { isError: true } : {}),
      })
    }
    return out
  }

  private compactStep(id: string, summary: string, at?: number): OpencodeRawEvent[] {
    const stamp = at !== undefined ? { at } : {}
    const capped = this.deps.capBody(summary)
    return [
      { kind: 'tool', ...stamp, callId: id, tool: 'compact', label: 'context compacted' },
      { kind: 'tool-result', ...stamp, callId: id, output: capped.text, ...(capped.truncated ? { outputTruncated: true } : {}) },
    ]
  }

  private errorStep(id: string, error: unknown, at?: number): OpencodeRawEvent[] {
    const body = JSON.stringify(error ?? null)
    if (this.errorsThisTurn.has(body)) return []
    this.errorsThisTurn.add(body)
    const e = error as Record<string, any> | null
    const name = e && typeof e.name === 'string' ? e.name : 'error'
    const msg = e?.data && typeof e.data.message === 'string' ? e.data.message : typeof error === 'string' ? error : body
    const capped = this.deps.capBody(msg)
    const stamp = at !== undefined ? { at } : {}
    if (name === 'MessageAbortedError') {
      // An interrupt (/stop, owner abort) is a control outcome, not a failure.
      return [
        { kind: 'tool', ...stamp, callId: id, tool: 'interrupt', label: 'interrupted' },
        { kind: 'tool-result', ...stamp, callId: id, output: capped.text },
      ]
    }
    return [
      { kind: 'tool', ...stamp, callId: id, tool: 'session.error', label: name },
      { kind: 'tool-result', ...stamp, callId: id, output: capped.text, ...(capped.truncated ? { outputTruncated: true } : {}), isError: true },
    ]
  }

  private onSessionError(error: unknown, at?: number): OpencodeRawEvent[] {
    // Assistant errors also arrive on message.updated(info.error): errorStep dedups
    // by body within the turn, so the same native failure renders once.
    this.closeAllOpen()
    return this.errorStep(`session.error#${JSON.stringify(error ?? null)}`, error, at)
  }

  private onPermissionAsked(p: Record<string, any>, at?: number): OpencodeRawEvent[] {
    const id = typeof p.id === 'string' ? `permission:${p.id}` : undefined
    if (!id || this.seenOf(id).tool) return []
    this.seenOf(id).tool = true
    const label = typeof p.permission === 'string' ? p.permission : typeof p.title === 'string' ? p.title : undefined
    const patterns = Array.isArray(p.patterns) ? p.patterns.filter((x: unknown) => typeof x === 'string') : []
    return [{ kind: 'tool', ...(at !== undefined ? { at } : {}), callId: id, tool: 'permission', ...(label ? { label } : {}), ...(patterns.length ? { input: patterns.join('\n') } : {}) }]
  }

  private onPermissionReplied(p: Record<string, any>, at?: number): OpencodeRawEvent[] {
    const rid = typeof p.requestID === 'string' ? p.requestID : typeof p.permissionID === 'string' ? p.permissionID : undefined
    if (!rid) return []
    const id = `permission:${rid}`
    const seen = this.seenOf(id)
    if (!seen.tool || seen.result) return []
    seen.result = true
    const reply = typeof p.reply === 'string' ? p.reply : typeof p.response === 'string' ? p.response : ''
    return [{ kind: 'tool-result', ...(at !== undefined ? { at } : {}), callId: id, output: reply, ...(reply === 'reject' ? { isError: true } : {}) }]
  }
}

// ── whole-journal scans (backfill, cause, session windows) ────────────────────

export const OPENCODE_JOURNAL_GENERATIONS = 4

/** Read the last `maxBytes` of one file as text (a line cut by the window is dropped). */
function readFileTail(path: string, maxBytes: number): { text: string; size: number } | null {
  try {
    const size = statSync(path).size
    // one byte earlier: a window starting exactly at a line start keeps that line
    const from = Math.max(0, size - maxBytes - 1)
    const buf = Buffer.allocUnsafe(size - from)
    const fd = openSync(path, 'r')
    let read: number
    try {
      read = readSync(fd, buf, 0, buf.length, from)
    } finally {
      closeSync(fd)
    }
    let text = buf.toString('utf8', 0, read)
    if (from > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    return { text, size }
  } catch {
    return null
  }
}

/** Parse journal lines from a byte window at the end of the journal, spanning the
 *  rotated generations (`.N` … `.1`, then the live file — core docs/20). Lines are
 *  returned in `seq` order, deduped by `seq` (a rotation racing the scan can show a
 *  line twice); lines without a numeric `seq` keep their position. */
export function readJournalTail(path: string, maxBytes: number): unknown[] {
  const texts: string[] = []
  let budget = maxBytes
  for (let g = 0; g <= OPENCODE_JOURNAL_GENERATIONS && budget > 0; g++) {
    const got = readFileTail(g === 0 ? path : `${path}.${g}`, budget)
    if (!got) {
      if (g === 0) continue // live file momentarily absent mid-rename
      break
    }
    texts.unshift(got.text)
    budget -= got.size
  }
  const out: unknown[] = []
  let sorted = true
  let prev = -Infinity
  for (const text of texts)
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)
        const seq = (obj as Record<string, unknown>)?.seq
        if (typeof seq === 'number') {
          if (seq <= prev) sorted = false
          prev = Math.max(prev, seq)
        }
        out.push(obj)
      } catch {}
    }
  if (sorted) return out
  const seqOf = (o: unknown) => (o as Record<string, unknown>)?.seq
  const seen = new Set<number>()
  return out
    .map((o, i) => ({ o, i, s: seqOf(o) }))
    .filter(x => typeof x.s !== 'number' || (!seen.has(x.s) && (seen.add(x.s), true)))
    .sort((x, y) => (typeof x.s === 'number' && typeof y.s === 'number' ? x.s - y.s : x.i - y.i))
    .map(x => x.o)
}

/** Session start instants (newest first): the first line time of each distinct
 *  native sessionID. Fresh → new id; resume keeps the id, so sleep/wake does not
 *  split a session — the same semantics as a Claude/Codex transcript file. */
export function opencodeSessionStarts(path: string, maxBytes = 32 * 1024 * 1024): number[] {
  const first = new Map<string, number>()
  for (const obj of readJournalTail(path, maxBytes)) {
    const l = obj as Record<string, any>
    if (l?.schema !== OPENCODE_SCHEMA || typeof l.sessionID !== 'string' || typeof l.time !== 'number') continue
    if (!first.has(l.sessionID)) first.set(l.sessionID, l.time)
  }
  return [...first.values()].sort((a, b) => b - a)
}
