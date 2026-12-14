// A delivery incident is not a mute peer. Never forward free-form diagnostic
// fields (including summary/content) for this kind, even from a newer daemon.
export const DELIVERY = 'notifier-undelivered'
export const GAP = 'delivery-audit-gap'
export const isDeliveryKind = (kind: unknown) => kind === DELIVERY || kind === GAP
const stableId = /^(nu|gap)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const natural = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0

function project(n: Record<string, any>) {
  if (!isDeliveryKind(n.kind) || n.audience !== 'owner' || typeof n.id !== 'string' || !stableId.test(n.id) ||
      !natural(n.revision) || !n.revision) return null
  const metadata = {
    audience: 'owner', id: n.id as string, revision: n.revision,
    ...(natural(n.createdMs) ? { createdMs: n.createdMs } : {}),
    ...(natural(n.lastMs) ? { lastMs: n.lastMs } : {}),
    ...(natural(n.expiresMs) ? { expiresMs: n.expiresMs } : {}),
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
    if (!isDeliveryKind(n?.kind)) { out.push(n); continue }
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
