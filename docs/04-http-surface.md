# 04 — HTTP surface

Everything is served on `http://127.0.0.1:<port>` by `web-runtime run`. The bundled
single-page client at `/` is the reference consumer; the API is plain JSON + SSE.

| Path | Method | Purpose |
|---|---|---|
| `/` | GET | the console client (self-contained HTML, no external assets) |
| `/api/meta` | GET | `{ owner, runtime, version, daemon: { version, fleet } }` |
| `/api/health` | GET | fleet discovery verdict (`{ ok, fleet: { base, version } \| null }`) |
| `/api/messages` | GET | the in-memory history ring (`{ messages: ConsoleMessage[] }`) |
| `/api/stream` | GET | SSE: every recorded message as `event: message` |
| `/api/send` | POST | `{ peer, message, topic? }` → deliver from the owner's web identity |
| `/api/fleet/snapshot` | GET | pass-through of daemon `GET /fleet/v1/snapshot` |
| `/api/fleet/events` | GET | SSE pass-through of daemon `GET /fleet/v1/events?replay=N` |

## ConsoleMessage

```json
{
  "id": 42,
  "ts": "2026-07-15T00:00:00.000Z",
  "dir": "in",
  "peer": "boris",
  "runtime": "claude",
  "intelligence": "artificial",
  "sentAt": "2026-07-15T02:59:59+03:00",
  "topic": "mvp-console",
  "text": "…",
  "attachments": ["/path/on/host.png"]
}
```

- `dir: "in"` — a peer's envelope off stdin; `peer` is the sender.
- `dir: "out"` — a console-sent message; `peer` is the target. Recorded ONLY after the
  daemon confirmed delivery (a failed send returns 502 and records nothing).

## Verdicts

- `POST /api/send` → `200 { ok: true, message }` | `400` (validation) |
  `502 { ok: false, error }` (honest delivery failure, verbatim daemon reason).
- Fleet proxies degrade with `502 { error }` when the daemon is not discoverable or
  unreachable — the panel shows the daemon as down rather than pretending.

## SSE conventions

Both streams send `retry: 3000` and comment heartbeats (`: hb`) every 25 s; the fleet
pass-through preserves the daemon's own `id:`/`event:` framing (at-least-once, dedup
on the client per the fleet contract).
