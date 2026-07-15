// Fleet API client — the console's LOOPBACK-ONLY window into the daemon (docs
// 15 — Fleet API). The daemon's surface stays private to this host: the browser talks
// ONLY to the console server, and the console server talks to the daemon on loopback.
//
// Discovery (normative): read <IAPEER_ROOT>/state/iapeer/router.json. A daemon that
// serves the fleet API advertises `"fleet": 1` next to the active `sock`/`tcp`
// addresses. Absent file / absent marker ⇒ no fleet API ⇒ the console degrades (the
// panel reports the daemon as down; chat delivery is independent — it goes через the
// `iapeer send` CLI).
//
// Auth: when the daemon is gated by IAPEER_BEARER_TOKEN, every request carries the
// bearer from the environment — the token is never persisted by this package.

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { resolveIapeerRoot } from './manifest.ts'

export interface FleetEndpoint {
  /** Origin base for fleet paths, e.g. `http://127.0.0.1:8765` (no trailing slash). */
  base: string
  /** Daemon version advertised in router.json (observability only). */
  version?: string
  headers: Record<string, string>
}

export interface RouterInfo {
  sock?: string
  tcp?: string
  version?: string
  fleet?: number
}

export function routerJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'state', 'iapeer', 'router.json')
}

export function readRouterInfo(env: NodeJS.ProcessEnv = process.env): RouterInfo | null {
  const path = routerJsonPath(env)
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    return raw && typeof raw === 'object' ? (raw as RouterInfo) : null
  } catch {
    return null
  }
}

/** Resolve the fleet endpoint per the discovery contract, or null when the daemon does
 *  not advertise the fleet API (pre-fleet daemon / no daemon). Re-read PER REQUEST by
 *  the callers — the daemon may restart onto a new address while the console runs. */
export function resolveFleetEndpoint(env: NodeJS.ProcessEnv = process.env): FleetEndpoint | null {
  const info = readRouterInfo(env)
  if (!info || info.fleet === undefined || info.fleet < 1) return null
  if (!info.tcp) return null
  let base: string
  try {
    base = new URL(info.tcp).origin
  } catch {
    return null
  }
  const headers: Record<string, string> = {}
  const bearer = env.IAPEER_BEARER_TOKEN?.trim()
  if (bearer) headers.Authorization = `Bearer ${bearer}`
  return { base, ...(info.version ? { version: info.version } : {}), headers }
}

export interface FleetProxyResult {
  status: number
  body: string
  contentType: string
}

/** GET a fleet JSON path (snapshot / peer card) and return it for pass-through. Honest
 *  degradation: discovery failure and network failure are DISTINCT 502 bodies. */
export async function fleetGetJson(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<FleetProxyResult> {
  const endpoint = resolveFleetEndpoint(env)
  if (!endpoint) {
    return {
      status: 502,
      body: JSON.stringify({ error: 'iapeer daemon fleet API is not advertised (router.json missing or pre-fleet)' }),
      contentType: 'application/json',
    }
  }
  try {
    const res = await fetch(`${endpoint.base}${path}`, { headers: endpoint.headers })
    const body = await res.text()
    return { status: res.status, body, contentType: res.headers.get('content-type') ?? 'application/json' }
  } catch (err) {
    return {
      status: 502,
      body: JSON.stringify({
        error: `iapeer daemon unreachable at ${endpoint.base}: ${err instanceof Error ? err.message : String(err)}`,
      }),
      contentType: 'application/json',
    }
  }
}

/** POST a fleet JSON path (peer control commands — docs 15: POST
 *  /fleet/v1/peers/<peer>/(wake|stop|start|new|refresh|interrupt|compact)) and return
 *  the upstream verdict for pass-through. Same honest-degradation contract as GETs. */
export async function fleetPostJson(
  path: string,
  body: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<FleetProxyResult> {
  const endpoint = resolveFleetEndpoint(env)
  if (!endpoint) {
    return {
      status: 502,
      body: JSON.stringify({ error: 'iapeer daemon fleet API is not advertised (router.json missing or pre-fleet)' }),
      contentType: 'application/json',
    }
  }
  try {
    const res = await fetch(`${endpoint.base}${path}`, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })
    const text = await res.text()
    return { status: res.status, body: text, contentType: res.headers.get('content-type') ?? 'application/json' }
  } catch (err) {
    return {
      status: 502,
      body: JSON.stringify({
        error: `iapeer daemon unreachable at ${endpoint.base}: ${err instanceof Error ? err.message : String(err)}`,
      }),
      contentType: 'application/json',
    }
  }
}

/** Open the daemon's SSE event stream for pass-through proxying. Returns the upstream
 *  Response (streaming body) or an error result. The caller pipes `response.body`
 *  straight to the browser — at-least-once/dedup semantics stay the client's duty per
 *  the fleet contract (obligation 3). */
export async function fleetOpenEvents(
  replay: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: true; response: Response } | { ok: false; status: number; body: string }> {
  const endpoint = resolveFleetEndpoint(env)
  if (!endpoint) {
    return {
      ok: false,
      status: 502,
      body: JSON.stringify({ error: 'iapeer daemon fleet API is not advertised (router.json missing or pre-fleet)' }),
    }
  }
  const bounded = Math.max(0, Math.min(500, Math.floor(replay)))
  try {
    const response = await fetch(`${endpoint.base}/fleet/v1/events?replay=${bounded}`, {
      headers: { ...endpoint.headers, Accept: 'text/event-stream' },
    })
    if (!response.ok || !response.body) {
      const body = await response.text().catch(() => '')
      return { ok: false, status: 502, body: JSON.stringify({ error: `fleet events refused: ${response.status} ${body}`.trim() }) }
    }
    return { ok: true, response }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      body: JSON.stringify({
        error: `iapeer daemon unreachable at ${endpoint.base}: ${err instanceof Error ? err.message : String(err)}`,
      }),
    }
  }
}
