#!/usr/bin/env bun
// web-runtime — the web presence-runtime router: the owner's browser console.
//
// web is the fourth *-runtime after telegram, notifier and voicetalk: it makes a
// loopback web console one more runtime through which the OWNER (a human, natural
// peer) talks to the fleet — chat with any peer + a live fleet panel — exactly as
// telegram-runtime does through Telegram. It is a long-running ROUTER (foundation
// adapter kind:'router'), pumping IAP envelopes both directions:
//
//   • OUTBOUND (fleet → owner): the supervisor writes <iap>…</iap> envelopes to this
//     process's STDIN (send_to_peer(<owner>, runtime="web")); the reader parses each
//     and pushes it to the connected browser clients over SSE (+ a bounded in-memory
//     history ring for page loads).
//   • INBOUND (owner → fleet): the browser POSTs to the loopback HTTP API; the
//     console frames the message (modality frame) and delivers it to the target peer
//     through the daemon (`iapeer send`) FROM the owner's identity
//     (PEER_RUNTIME=web) — so recipients see from-runtime=web.
//
// The FLEET PANEL is a loopback pass-through proxy of the daemon's Fleet API (docs
// 15): the browser talks only to this server; the daemon stays loopback-only.
//
// SECURITY MODEL: the server binds 127.0.0.1 ONLY (hard invariant). External access
// is the operator's tunnel + auth gate terminating on this host. No secrets are
// stored by this package; the optional daemon bearer comes from the environment.
//
// NO sender-guard (same decision as voicetalk): the console is a single local
// endpoint of the owner — any fleet peer may answer into it.

import { mkdirSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import {
  BIN_NAME,
  DEFAULT_PORT,
  IAPEER_DIR,
  NAME_RE,
  PACKAGE_NAME,
  PEER_PROFILE_FILE,
  RUNTIME,
  VERSION,
  BIND_HOST,
} from './constants.ts'
import { selfInstall } from './selfInstall.ts'
import { runSelfConfig, parsePort } from './selfConfig.ts'
import { writeJsonAtomic } from './fsAtomic.ts'
import { extractIapEnvelopes, parseIapEnvelope, isIntelligence, type IapEnvelope, type Intelligence } from './envelope.ts'
import { frameConsoleInbound, iapDeliveryFailureVerdict, iapEnv, runIapSendCommand } from './iapSend.ts'
import { ActivityEngine } from './activity.ts'
import { activityEnabled, listRegistryPeers } from './commands.ts'
import { HistoryStore, TurnStore, historyFilePath, turnsFilePath } from './history.ts'
import { DEFAULT_PUSH_SUBJECT, loadOrCreateVapid, vapidFileNote } from './push.ts'
import { PushDispatcher, SubscriptionStore, subscriptionsFilePath } from './pushService.ts'
import { fleetGetJson } from './fleet.ts'
import { noteFleetSnapshot } from './opencode.ts'
import { MessageHub, startConsoleServer, type SendVerdict } from './server.ts'
import { readRouterInfo, resolveFleetEndpoint, routerJsonPath } from './fleet.ts'
import { readManifest } from './manifest.ts'

type Flags = Record<string, string | boolean | string[]>

class WebRuntimeError extends Error {}

// ─────────────────────────────────────────────────────────────────────────────
// argv + small utilities
// ─────────────────────────────────────────────────────────────────────────────

function usage(): string {
  return `Usage:
  ${BIN_NAME}                          # self-install (npx contract): bin on PATH + manifest
  ${BIN_NAME} self-install             # explicit self-install (idempotent)
  ${BIN_NAME} self-config              # per-peer self-config hook (foundation-invoked)
  ${BIN_NAME} interface --port <n>     # set this peer's console port (interfaces.web.port)
  ${BIN_NAME} run [--port <n>]         # console router loop (HTTP on ${BIND_HOST})
  ${BIN_NAME} doctor [--json]          # health: profile, port, daemon discovery, manifest
  ${BIN_NAME} --version
  ${BIN_NAME} --help`
}

function setFlag(flags: Flags, key: string, value: string | boolean): void {
  const previous = flags[key]
  if (previous === undefined) {
    flags[key] = value
    return
  }
  if (Array.isArray(previous)) {
    previous.push(String(value))
    return
  }
  flags[key] = [String(previous), String(value)]
}

/** Minimal argv parser: positionals + `--flag` / `--flag=value` / `--flag value`. Pure
 *  and exported so dispatch is unit-testable without spawning a process. */
export function parseFlags(argv: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = []
  const flags: Flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const raw = arg.slice(2)
    const eq = raw.indexOf('=')
    if (eq >= 0) {
      setFlag(flags, raw.slice(0, eq), raw.slice(eq + 1))
      continue
    }
    const next = argv[i + 1]
    if (!next || next.startsWith('--')) {
      setFlag(flags, raw, true)
      continue
    }
    i++
    setFlag(flags, raw, next)
  }
  return { positional, flags }
}

function stringFlag(flags: Flags, key: string): string | undefined {
  const value = flags[key]
  if (Array.isArray(value)) return value.at(-1)
  return typeof value === 'string' ? value : undefined
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function nowIso(): string {
  return new Date().toISOString()
}

/** Structured event line to stderr — the supervisor captures it into the pane-log, so
 *  a forensic grep on the JSON stream reconstructs every routing decision. */
function logEvt(evt: string, fields: Record<string, unknown>): void {
  process.stderr.write(`${BIN_NAME} ${JSON.stringify({ ts: nowIso(), evt, ...fields })}\n`)
}

function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

// ─────────────────────────────────────────────────────────────────────────────
// peer profile
// ─────────────────────────────────────────────────────────────────────────────

const HUMAN_RUNTIMES = new Set(['telegram', 'voicetalk', 'discord', 'matrix', 'email', 'web'])
const SCRIPTED_RUNTIMES = new Set(['webhook', 'api', 'cron'])

function defaultIntelligenceForRuntime(runtime: string): Intelligence {
  if (HUMAN_RUNTIMES.has(runtime)) return 'natural'
  if (SCRIPTED_RUNTIMES.has(runtime)) return 'absent'
  return 'artificial'
}

/** The web peer binding (narrow schema): the loopback console port. */
type WebInterface = {
  port?: number
}

type PeerProfile = {
  personality: string
  runtime: string
  runtimes: string[]
  description: string
  intelligence: Intelligence
  interfaces?: {
    web?: WebInterface
    [key: string]: unknown
  }
}

function peerProfilePath(cwd = process.cwd()): string {
  return join(cwd, IAPEER_DIR, PEER_PROFILE_FILE)
}

function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch (err) {
    throw new WebRuntimeError(`${path} is invalid JSON: ${formatError(err)}`)
  }
}

/** Read the local peer profile, resolving identity defensively (prefer
 *  `default_runtime`, fall back to the legacy `runtime` mirror) and preserving
 *  `interfaces` verbatim. */
function readPeerProfile(cwd = process.cwd()): PeerProfile | null {
  const raw = readJsonFile<Partial<PeerProfile> & { default_runtime?: string; runtime?: string }>(
    peerProfilePath(cwd),
  )
  if (!raw) return null
  if (typeof raw.personality !== 'string') {
    throw new WebRuntimeError(`${peerProfilePath(cwd)} personality is required`)
  }
  const effectiveRuntime =
    typeof raw.default_runtime === 'string' && raw.default_runtime
      ? raw.default_runtime
      : typeof raw.runtime === 'string' && raw.runtime
        ? raw.runtime
        : undefined
  if (!effectiveRuntime) {
    throw new WebRuntimeError(`${peerProfilePath(cwd)} default_runtime (or legacy runtime) is required`)
  }
  const personality = raw.personality.trim().toLowerCase()
  if (!NAME_RE.test(personality)) {
    throw new WebRuntimeError(`personality must match /^[a-z][a-z0-9-]{0,31}$/, got "${personality}"`)
  }
  const runtimes = Array.isArray(raw.runtimes)
    ? raw.runtimes.filter((item): item is string => typeof item === 'string')
    : [effectiveRuntime]
  const intelligence: Intelligence = isIntelligence(raw.intelligence)
    ? raw.intelligence
    : defaultIntelligenceForRuntime(effectiveRuntime)
  return {
    personality,
    runtime: effectiveRuntime,
    runtimes: unique([effectiveRuntime, ...runtimes]),
    description: typeof raw.description === 'string' ? raw.description : '',
    intelligence,
    ...(raw.interfaces && typeof raw.interfaces === 'object' && !Array.isArray(raw.interfaces)
      ? { interfaces: raw.interfaces }
      : {}),
  }
}

function webInterface(profile: PeerProfile): WebInterface {
  const iface = profile.interfaces?.web
  return iface && typeof iface === 'object' ? iface : {}
}

function ensureCurrentProfile(cwd = process.cwd()): PeerProfile {
  const profile = readPeerProfile(cwd)
  if (!profile) {
    throw new WebRuntimeError(`missing ${peerProfilePath(cwd)} — provision the peer first`)
  }
  return profile
}

function ensureScaffold(cwd = process.cwd()): void {
  mkdirSync(join(cwd, IAPEER_DIR, 'runtimes', RUNTIME), { recursive: true, mode: 0o700 })
}

/** Set interfaces.web on the LOCAL profile, preserving every other field (RAW
 *  read-merge-write so the foundation-provisioned identity round-trips untouched). */
function setWebInterface(cwd: string, patch: WebInterface): Record<string, unknown> {
  const path = peerProfilePath(cwd)
  const raw = (readJsonFile<Record<string, unknown>>(path) ?? {}) as Record<string, unknown>
  const interfaces =
    raw.interfaces && typeof raw.interfaces === 'object' && !Array.isArray(raw.interfaces)
      ? { ...(raw.interfaces as Record<string, unknown>) }
      : {}
  const web =
    (interfaces as { web?: unknown }).web && typeof (interfaces as { web?: unknown }).web === 'object'
      ? { ...((interfaces as { web: Record<string, unknown> }).web) }
      : {}
  if (patch.port !== undefined) web.port = patch.port
  ;(interfaces as Record<string, unknown>).web = web
  const merged = { ...raw, interfaces }
  writeJsonAtomic(path, merged)
  return merged
}

// ─────────────────────────────────────────────────────────────────────────────
// port resolution
// ─────────────────────────────────────────────────────────────────────────────

/** Console port: --port flag > WEB_RUNTIME_PORT env > interfaces.web.port > default.
 *  Exported for tests. */
export function resolvePort(args: {
  flagValue?: string
  env?: NodeJS.ProcessEnv
  profilePort?: unknown
}): number {
  if (args.flagValue !== undefined) return parsePort(args.flagValue)
  const envRaw = (args.env ?? process.env).WEB_RUNTIME_PORT?.trim()
  if (envRaw) return parsePort(envRaw)
  if (typeof args.profilePort === 'number' && Number.isInteger(args.profilePort)) {
    return parsePort(String(args.profilePort))
  }
  return DEFAULT_PORT
}

// ─────────────────────────────────────────────────────────────────────────────
// run — the console router loop
// ─────────────────────────────────────────────────────────────────────────────

/** OUTBOUND reader: parse <iap>…</iap> envelopes off STDIN (the supervisor writes
 *  them here) and record each into the hub (which fans out to the connected browser
 *  clients), serialized. */
function installStdinEnvelopeReader(hub: MessageHub, owner: string): void {
  let buffer = ''
  const onChunk = (chunk: unknown) => {
    buffer += String(chunk)
    const extracted = extractIapEnvelopes(buffer)
    buffer = extracted.rest
    for (const raw of extracted.envelopes) {
      let envelope: IapEnvelope
      try {
        envelope = parseIapEnvelope(raw)
      } catch (err) {
        // No-silent-drop contract: ANY envelope this bridge gives up on MUST leave a
        // structured drop event with the reason.
        logEvt('envelope.drop', { stage: 'parse', reason: formatError(err) })
        continue
      }
      const recorded = hub.recordInbound(envelope)
      logEvt('envelope.recorded', {
        id: recorded.id,
        to: owner,
        from: envelope.fromPersonality,
        fromRuntime: envelope.fromRuntime,
        chars: envelope.message.length,
        attachments: envelope.attachments.length,
        preview: oneLine(envelope.message, 80),
      })
    }
  }
  // Raw mode disables the pty line-discipline cap (MAX_CANON ~1024B) that would
  // truncate a long single-line envelope. Guard on isTTY: setRawMode throws on a
  // piped stdin.
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', onChunk)
  process.stdin.resume()
}

async function runCommand(extraArgs: string[]): Promise<void> {
  const { flags } = parseFlags(extraArgs)
  ensureScaffold()
  const owner = ensureCurrentProfile()
  if (owner.intelligence !== 'natural') {
    // web is a HUMAN channel (foundation adapter allows natural/absent; this console
    // represents the OWNER). Fail loud rather than serve the fleet door to an agent.
    throw new WebRuntimeError(
      `web console is the owner's channel — peer "${owner.personality}" has intelligence=${owner.intelligence}, expected natural`,
    )
  }
  const port = resolvePort({
    flagValue: stringFlag(flags, 'port'),
    env: process.env,
    profilePort: webInterface(owner).port,
  })
  const iapBin = process.env.WEB_RUNTIME_IAP_BIN ?? process.env.IAP_BIN ?? 'iapeer'
  const hub = new MessageHub()

  // Durable history: load the persisted tail, continue ids after it, and persist
  // every recorded message (the subscriber runs synchronously inside record()).
  const store = new HistoryStore(historyFilePath(process.env))
  const loaded = store.load()
  hub.adopt(store.lastId, store.query({ limit: 500 }))
  hub.subscribe(m => store.append(m))
  logEvt('history.loaded', { file: historyFilePath(process.env), messages: loaded, lastId: store.lastId })

  const send = async (
    target: string,
    message: string,
    topic?: string,
    attachments?: string[],
  ): Promise<SendVerdict> => {
    const result = await runIapSendCommand({
      bin: iapBin,
      cwd: process.cwd(),
      env: iapEnv(owner.personality),
      targetPersonality: target,
      message: frameConsoleInbound(message, owner.personality),
      ...(topic ? { topic } : {}),
      ...(attachments?.length ? { attachments } : {}),
    })
    if (result.ok) {
      if (result.deliveredRuntime) activity.noteDelivery(target, result.deliveredRuntime)
      return { ok: true }
    }
    return { ok: false, detail: iapDeliveryFailureVerdict(result) }
  }

  // Durable история ХОДОВ (правка владельца): завершённые блоки работы должны
  // пережить Cmd+R — их собирает движок на сервере и пишет сюда.
  const turns = new TurnStore(turnsFilePath(process.env))
  const loadedTurns = turns.load()
  logEvt('turns.loaded', { file: turnsFilePath(process.env), turns: loadedTurns })

  // Live activity engine (веха 2): transcript-tail + pane-log quiescence. The
  // console never shows the OWNER's own activity — only fleet peers'.
  const activity = new ActivityEngine({
    env: process.env,
    log: logEvt,
    enabled: peer => activityEnabled(peer, process.env),
    listPeers: () => listRegistryPeers(process.env).filter(p => p !== owner.personality),
    ownerPersonality: owner.personality,
    lastRecordedTurnEnd: peer => {
      const last = turns.query({ peer, limit: 1 })
      return last.length ? last[0].endedAt : 0
    },
    lastMessageId: peer => {
      const last = store.query({ peer, limit: 1 })
      return last.length ? last[0].id : 0
    },
    onTurnComplete: turn => {
      turns.append(turn)
      logEvt('turn.recorded', { peer: turn.peer, steps: turn.steps.length, ms: turn.durationMs, afterId: turn.afterId })
    },
  })

  // Своё сообщение записалось — переякорить стартовавший ход на него (гонка
  // «turn-start раньше вердикта демона» перестаёт путать хронологию ленты).
  hub.subscribe(m => {
    if (m.dir === 'out') activity.noteOwnerMessage(m.peer, m.id)
  })

  // Наблюдение включено ВСЕГДА, а не только пока открыт браузер. Иначе история
  // работы записывалась бы лишь когда владелец смотрит — а он хочет видеть ходы,
  // которые случились ДО того, как он открыл консоль. Цена невелика: скан —
  // stat по реестру раз в 2с, транскрипт тейлится только у занятых пиров.
  activity.subscribeSummary(() => {})

  // ── Push: владелец узнаёт об ответе пира и об аппруве, не заходя в консоль ──
  // Ключи VAPID: генерятся один раз в файл 0600. Приватный — секрет уровня двери во
  // флот: не в argv, не в логи, не в plaintext-конфиг (сегодняшний урок с токеном).
  const vapid = await loadOrCreateVapid(process.env.WEB_RUNTIME_PUSH_SUBJECT || DEFAULT_PUSH_SUBJECT, process.env)
  const subscriptions = new SubscriptionStore(subscriptionsFilePath(process.env))
  const loadedSubs = subscriptions.load()
  const pushes = new PushDispatcher({ store: subscriptions, keys: vapid, env: process.env, log: logEvt })
  logEvt('push.ready', { subscriptions: loadedSubs, vapid: vapidFileNote(process.env) })

  // Повод 1: ответ пира владельцу. Хаб у нас и так есть — просто ещё один подписчик.
  hub.subscribe(m => {
    void pushes.onInboundMessage(m).catch(() => {})
  })

  // Повод 2: заявка на подтверждение. Опрашиваем очередь брокера, а не держим своё
  // SSE-плечо: при дедлайне аппрува в 300с задержка ≤5с — 1.7% окна, зато на
  // порядок меньше отказных режимов, чем у долгоживущего соединения.
  const pushedApprovals = new Set<string>()
  const pollApprovals = async (): Promise<void> => {
    if (!subscriptions.size()) return // некому слать — не тревожим демона
    const r = await fleetGetJson('/fleet/v1/approvals', process.env)
    if (r.status !== 200) return
    let items: Array<{ id: string; personality?: string; kind?: string; tool?: string }> = []
    try {
      const parsed = JSON.parse(r.body) as { approvals?: typeof items }
      items = parsed.approvals ?? []
    } catch {
      return
    }
    const live = new Set(items.map(i => i.id))
    for (const id of pushedApprovals) if (!live.has(id)) pushedApprovals.delete(id) // решён/истёк
    for (const item of items) {
      if (pushedApprovals.has(item.id)) continue // один аппрув — один баннер
      pushedApprovals.add(item.id)
      await pushes.onApprovalRequest(item).catch(() => {})
    }
  }
  // Повод 3: пир онемел из-за ошибки API (док 19). Ключ дедупа — СУТЬ события, а
  // не id: id не переживает рестарт демона (обязанность 5 контракта). При старте
  // консоли доску «затравливаем» молча: notice никто не ждёт, и будить владельца
  // из-за НАШЕГО рестарта тем, что он мог уже видеть, — шум.
  const pushedNotices = new Set<string>()
  let noticesSeeded = false
  const noticeKey = (n: Record<string, unknown>): string =>
    [n.personality, n.runtime, n.kind, n.errorType, n.model].join('|')
  const pollNotices = async (): Promise<void> => {
    if (!subscriptions.size()) return
    const r = await fleetGetJson('/fleet/v1/notices', process.env)
    if (r.status !== 200) return
    let items: Array<Record<string, any>> = []
    try {
      items = (JSON.parse(r.body) as { notices?: typeof items }).notices ?? []
    } catch {
      return
    }
    const live = new Set(items.map(noticeKey))
    for (const k of pushedNotices) if (!live.has(k)) pushedNotices.delete(k) // TTL истёк
    for (const item of items) {
      const key = noticeKey(item)
      if (pushedNotices.has(key)) continue
      pushedNotices.add(key)
      if (!noticesSeeded) continue // первый проход — только затравка, без баннеров
      await pushes.onNotice(item as any).catch(() => {})
    }
    noticesSeeded = true
  }

  // OpenCode private dirs are answered by the core in the fleet snapshot (docs/15
  // runtimes[].private_dir); the activity engine never derives them from the root.
  const pollPrivateDirs = async (): Promise<void> => {
    const r = await fleetGetJson('/fleet/v1/snapshot', process.env)
    if (r.status !== 200) return // keep the last answer while the daemon is away
    try {
      noteFleetSnapshot(JSON.parse(r.body))
    } catch {}
  }
  void pollPrivateDirs().catch(() => {})

  const approvalTimer = setInterval(() => {
    void pollPrivateDirs().catch(() => {})
    void pollApprovals().catch(() => {})
    void pollNotices().catch(() => {})
  }, 5_000)

  const server = startConsoleServer({
    port,
    owner: owner.personality,
    send,
    hub,
    store,
    env: process.env,
    log: logEvt,
    activity,
    turns,
    push: { publicKey: vapid.publicKey, store: subscriptions },
  })
  installStdinEnvelopeReader(hub, owner.personality)

  const cleanup = () => {
    try {
      clearInterval(approvalTimer)
    } catch {}
    try {
      activity.stop()
    } catch {}
    try {
      server.stop(true)
    } catch {}
  }
  process.once('exit', cleanup)
  process.once('SIGINT', () => {
    cleanup()
    process.exit(130)
  })
  process.once('SIGTERM', () => {
    cleanup()
    process.exit(143)
  })

  const fleet = resolveFleetEndpoint(process.env)
  logEvt('run', {
    owner: owner.personality,
    url: `http://${BIND_HOST}:${server.port}/`,
    iapBin,
    fleet: fleet ? fleet.base : null,
  })
  process.stderr.write(
    `${BIN_NAME}: running ${RUNTIME}-${owner.personality}; console http://${BIND_HOST}:${server.port}/ ` +
      `(loopback-only; external access is the operator's tunnel)\n`,
  )

  // Run forever — the supervisor (launchd KeepAlive) owns the lifecycle; we exit only
  // on a signal. Never resolves.
  await new Promise<never>(() => {})
}

// ─────────────────────────────────────────────────────────────────────────────
// interface / self-install / self-config / doctor
// ─────────────────────────────────────────────────────────────────────────────

async function interfaceCommand(args: string[]): Promise<void> {
  const { flags } = parseFlags(args)
  const portRaw = stringFlag(flags, 'port')
  if (portRaw === undefined) {
    throw new WebRuntimeError('interface requires --port <n>')
  }
  const port = parsePort(portRaw)
  ensureCurrentProfile() // assert the profile exists before patching
  const merged = setWebInterface(process.cwd(), { port })
  process.stdout.write(`${peerProfilePath(process.cwd())}\n`)
  printJson(merged)
}

// `web-runtime` (bare) / `self-install`: the npx self-deploy contract. Place the
// launcher on PATH (a self-contained compiled snapshot, overwriting any legacy
// symlink) + write the runtime manifest at <IAPEER_ROOT>/runtimes/web/runtime.json
// (NO peers[] — operator-add). IDEMPOTENT. After it, `iapeer create <owner> --runtime
// web` resolves the launcher, bakes it into the always-on plist (WEB_RUNTIME_BIN),
// and runs the per-peer self-config hook.
async function selfInstallCommand(): Promise<void> {
  const r = selfInstall({ env: process.env, sourceEntry: import.meta.path })
  process.stdout.write(`${BIN_NAME} self-install (idempotent)\n`)
  process.stdout.write(`  bin:      ${r.binPath}  (${r.binMode})\n`)
  process.stdout.write(`  manifest: ${r.manifestPath}\n`)
  process.stdout.write(`  root:     ${r.root}\n`)
  process.stdout.write(`  docs:     ${r.docs.copied ? r.docs.dest : `skipped (${r.docs.reason ?? 'unknown'})`}\n`)
  logEvt('self-install', {
    bin: r.binPath,
    manifest: r.manifestPath,
    binMode: r.binMode,
    root: r.root,
    docs: r.docs,
  })
}

// `web-runtime self-config`: the PER-PEER hook the foundation invokes inside
// createPeer→initPeer (cwd = peer cwd, IAPEER_PEER_* in env). Merges this owner's
// console binding (port, from env) into the local peer profile, PRESERVING the
// foundation-provisioned identity (intelligence=natural). exit 0 = configured.
async function selfConfigCommand(): Promise<void> {
  const r = runSelfConfig({ env: process.env, cwd: process.cwd() })
  process.stdout.write(`${r.profilePath}\n`)
  process.stdout.write(
    `${BIN_NAME} self-config: configured peer "${r.personality}"${r.port !== undefined ? ` port=${r.port}` : ''}\n`,
  )
  logEvt('self-config', { personality: r.personality, port: r.port ?? null, profile: r.profilePath })
}

/** The contract self-description (runtime id / version / bin / package). Pure +
 *  exported so a test asserts the contract values without running the CLI. */
export function doctorReport(): { runtime: string; version: string; bin: string; package: string } {
  return { runtime: RUNTIME, version: VERSION, bin: BIN_NAME, package: PACKAGE_NAME }
}

async function doctorCommand(args: string[]): Promise<void> {
  const { flags } = parseFlags(args)
  const problems: string[] = []
  let profile: PeerProfile | null = null
  try {
    profile = readPeerProfile(process.cwd())
  } catch (err) {
    problems.push(formatError(err))
  }
  if (!profile) problems.push(`${peerProfilePath(process.cwd())} missing`)
  if (profile && profile.intelligence !== 'natural') {
    problems.push(`peer intelligence is ${profile.intelligence}, web console requires natural`)
  }
  let port: number | null = null
  try {
    port = resolvePort({ env: process.env, profilePort: profile ? webInterface(profile).port : undefined })
  } catch (err) {
    problems.push(formatError(err))
  }
  const router = readRouterInfo(process.env)
  const fleet = resolveFleetEndpoint(process.env)
  if (!router) problems.push(`${routerJsonPath(process.env)} missing — is the iapeer daemon installed?`)
  else if (!fleet) problems.push('daemon does not advertise the fleet API (pre-fleet daemon?) — the panel will degrade')
  const manifest = readManifest(process.env)
  if (!manifest) problems.push('runtime manifest missing — run `web-runtime self-install`')
  const result = {
    ...doctorReport(),
    ok: problems.length === 0,
    cwd: process.cwd(),
    profile_path: peerProfilePath(process.cwd()),
    owner: profile ? { personality: profile.personality, intelligence: profile.intelligence } : null,
    port,
    bind: BIND_HOST,
    daemon: router ? { version: router.version ?? null, fleet: (router.fleet ?? 0) >= 1 } : null,
    manifest: manifest ? { version: manifest.version ?? null } : null,
    problems,
  }
  if (flags.json) printJson(result)
  else {
    process.stdout.write(`runtime: ${result.runtime}\nversion: ${result.version}\nbin:     ${result.bin}\n`)
    process.stdout.write(`${result.ok ? 'ok' : 'not ok'}\n`)
    for (const problem of problems) process.stdout.write(`- ${problem}\n`)
  }
  if (!result.ok) process.exitCode = 1
}

// ─────────────────────────────────────────────────────────────────────────────
// entry
// ─────────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  const { flags } = parseFlags(process.argv.slice(2))
  if (flags.version === true || flags.v === true) {
    process.stdout.write(`${VERSION}\n`)
    return
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help' || (flags.help === true && !cmd)) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  if (!cmd) {
    // Bare invocation = the npx self-install contract (the foundation's
    // defaultNpxRunner runs `npx -y <package>` with NO args).
    await selfInstallCommand()
    return
  }
  switch (cmd) {
    case 'self-install':
      await selfInstallCommand()
      return
    case 'self-config':
      await selfConfigCommand()
      return
    case 'interface':
      await interfaceCommand(rest)
      return
    case 'run':
      await runCommand(rest)
      return
    case 'doctor':
      await doctorCommand(rest)
      return
    default:
      process.stderr.write(`unknown command: ${cmd}\n\n${usage()}\n`)
      process.exitCode = 2
      return
  }
}

if (import.meta.main) {
  main().catch(err => {
    process.stderr.write(`${BIN_NAME}: ${formatError(err)}\n`)
    process.exit(1)
  })
}
