// A delivery incident is not a mute peer. Never forward free-form diagnostic
// fields (including summary/content) for this kind, even from a newer daemon.
export const DELIVERY = 'notifier-undelivered'
export const GAP = 'delivery-audit-gap'
export const MONITOR = 'monitor-silent'
export const isNotifierKind = (kind: unknown) => kind === DELIVERY || kind === GAP || kind === MONITOR
const stableId = /^(nu|gap|ms)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const natural = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0

function project(n: Record<string, any>) {
  if (!isNotifierKind(n.kind) || n.audience !== 'owner' || typeof n.id !== 'string' || !stableId.test(n.id) ||
      !natural(n.revision) || !n.revision) return null
  const metadata = {
    audience: 'owner', id: n.id as string, revision: n.revision,
    ...(natural(n.createdMs) ? { createdMs: n.createdMs } : {}),
    ...(natural(n.lastMs) ? { lastMs: n.lastMs } : {}),
    ...(natural(n.expiresMs) ? { expiresMs: n.expiresMs } : {}),
  }
  if (n.kind === MONITOR) {
    if (!n.id.startsWith('ms-') || ![1, 2].includes(n.revision) || n.recovered !== (n.revision === 2)) return null
    return { ...metadata, kind: MONITOR, recovered: n.recovered } as const
  }
  if (n.kind === GAP) {
    if (!n.id.startsWith('gap-') || n.revision !== 1) return null
    return { ...metadata, kind: GAP } as const
  }
  if (!n.id.startsWith('nu-') || typeof n.recovered !== 'boolean') return null
  const { waiting, unknown, expired, accepted } = n.counts ?? {}
  if (![waiting, unknown, expired, accepted].every(natural)) return null
  return {
    ...metadata, kind: DELIVERY,
    ...(natural(n.unclassified) && n.unclassified <= waiting + unknown + expired + accepted
      ? { unclassified: n.unclassified } : {}),
    recovered: n.recovered && !waiting && !unknown && !expired && accepted > 0,
    counts: { waiting, unknown, expired, accepted },
  } as const
}

export type IncidentIndex = Map<string, NonNullable<ReturnType<typeof project>>>

/** Share the high-water mark across list, detail and snapshot, including
 * across a browser reload. The daemon alone decides current membership. */
export function incident(n: Record<string, any>, latest?: IncidentIndex) {
  const next = project(n)
  if (!next || !latest) return next
  const previous = latest.get(next.id)
  if (previous && previous.revision >= next.revision) return previous
  latest.set(next.id, next)
  return next
}

/** Collapse duplicates before any push decision. Leave all older kinds intact. */
export function webNotices(rows: Record<string, any>[], latest?: IncidentIndex) {
  if (latest) {
    const now = Date.now()
    for (const [id, item] of latest) if (item.expiresMs && item.expiresMs <= now) latest.delete(id)
  }
  const out: Record<string, any>[] = []
  const index = new Map<string, number>()
  for (const n of rows) {
    if (!isNotifierKind(n?.kind)) { out.push(n); continue }
    const item = incident(n, latest)
    if (!item) continue
    const i = index.get(item.id)
    if (i === undefined) {
      index.set(item.id, out.length)
      out.push(item)
    } else if (item.revision > out[i].revision) out[i] = item
  }
  return out
}

// Reduce before dropping scope fields. A peer-bound record cannot become
// a global incident by losing its recipient during projection.
export function ownerNotices(rows: Record<string, any>[], latest: IncidentIndex) {
  const safe: Record<string, any>[] = []
  for (const n of rows) {
    if (!n || n.audience !== 'owner' || ['peer','target','recipient','fromPersonality'].some(k => k in n)) continue
    if (isNotifierKind(n.kind)) {
      if (!('personality' in n || 'runtime' in n || 'sessionId' in n)) safe.push(n)
      continue
    }
    const goal = n.kind === 'peer-goal-stalled'
    if ((!goal && n.kind !== 'peer-mute') || typeof n.id !== 'string' || !/^n[1-9]\d{0,15}$/.test(n.id) ||
        typeof n.personality !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(n.personality) ||
        n.personality === 'iapeer-system' || !natural(n.count) || !n.count ||
        !(n.runtime === 'codex' || (!goal && n.runtime === 'claude'))) continue
    const types = goal ? ['blocked','usage_limited','budget_limited'] :
      ['rate_limit','overloaded','rate_limit_reached','usage_limit_exceeded']
    const errorType = types.includes(n.errorType) ? n.errorType : 'unknown'
    if (goal && errorType === 'unknown') continue
    const { id, personality, kind, runtime, count, audience } = n
    const item: Record<string, unknown> = { id, personality, kind, runtime, count, audience, errorType }
    for (const field of ['createdMs','lastMs','expiresMs','resetsAtMs']) {
      if (natural(n[field]) && n[field] < 8640000000000000) item[field] = n[field]
    }
    if (!goal && typeof n.model === 'string' && /^[\w][\w.:+ -]{0,63}(?:\/[\w][\w.:+ -]{0,63})?$/.test(n.model) &&
        !n.model.includes('..')) item.model = n.model
    safe.push(item)
  }
  return webNotices(safe, latest)
}
