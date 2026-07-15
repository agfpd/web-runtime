# 04 — HTTP surface

Everything is served on `http://127.0.0.1:<port>` by `web-runtime run`. The bundled
single-page client at `/` is the reference consumer; the API is plain JSON + SSE.

| Path | Method | Purpose |
|---|---|---|
| `/` | GET | the console client (self-contained HTML, no external assets) |
| `/api/meta` | GET | `{ owner, runtime, version, daemon: { version, fleet } }` |
| `/api/health` | GET | fleet discovery verdict (`{ ok, fleet: { base, version } \| null }`) |
| `/api/messages` | GET | durable history; `?peer=&limit=&before=<id>` (scroll-up pagination) |
| `/api/stream` | GET | SSE: every recorded message as `event: message` |
| `/api/send` | POST | JSON `{ peer, message, topic? }` **or** multipart (`peer`, `message`, `topic?`, `files`×N) → deliver from the owner's web identity; slash commands intercepted (below) |
| `/api/file/<msgId>/<idx>` | GET | download a RECORDED attachment; `?download=1` forces attachment disposition |
| `/api/peer/<p>/commands` | GET | composer menu: `{ control:[{name,hint}], aliases:[{name,preview}], activity }` |
| `/api/peer/<p>/command` | POST | `{ command }` → daemon control verb via Fleet API |
| `/api/fleet/snapshot` | GET | pass-through of daemon `GET /fleet/v1/snapshot` |
| `/api/fleet/events` | GET | SSE pass-through of daemon `GET /fleet/v1/events?replay=N` |

## History

History is DURABLE: a JSONL append log at
`<IAPEER_ROOT>/runtimes/web/history/messages.jsonl` (0600/0700, size-rotated with one
predecessor kept, tail loaded on boot — ids continue across restarts). The in-memory
ring backs SSE fan-out; queries go to the store.

## Attachments

- **Browser → peer**: multipart `files` are persisted into
  `<IAPEER_ROOT>/runtimes/web/inbox/YYYY-MM/` (0600, sanitized basename) and delivered
  as `iapeer send --attachment <abs>` (≤ 20 files, per-file cap
  `WEB_RUNTIME_MAX_UPLOAD_MB`, default 50 MB).
- **Peer → browser**: envelope `<attachments>` paths are recorded on the message;
  the client renders/downloads them via `/api/file/<msgId>/<idx>`.
- **Allowlist invariant**: `/api/file` serves ONLY paths recorded inside console
  messages — there is deliberately no free-form path parameter; the console must never
  become an arbitrary file-read oracle. Inline `content-type` is limited to a media
  whitelist (images/audio/video/pdf/plain text); everything else — including svg/html —
  is `application/octet-stream` + attachment disposition + `nosniff`, so an uploaded
  file can never execute in the console origin.

## Slash commands (`POST /api/send`, pure-text messages starting with `/`)

- Control (bare): `/new` `/compact` `/stop`→`interrupt` (telegram parity) `/wake`
  `/refresh` `/interrupt` `/start` — routed to daemon
  `POST /fleet/v1/peers/<p>/<verb>`, NEVER delivered as chat text. The verdict is
  recorded as a `kind:"system"` message.
- `/activity [on|off|status]` — console-level per-peer toggle persisted in
  `<IAPEER_ROOT>/runtimes/web/settings.json` (the activity engine reads it).
- `/alias_*` — the peer's own `expansion.aliases` (re-read from its peer-profile per
  message, registry → cwd); expanded server-side, delivered as a normal message; typed
  trailing text is appended as a new paragraph.
- Any other `/token` is delivered VERBATIM (agents have their own slash surfaces).

## ConsoleMessage

```json
{
  "id": 42,
  "ts": "2026-07-15T00:00:00.000Z",
  "dir": "in",
  "peer": "boris",
  "kind": "system",
  "runtime": "claude",
  "intelligence": "artificial",
  "sentAt": "2026-07-15T02:59:59+03:00",
  "topic": "mvp-console",
  "text": "…",
  "attachments": ["/path/on/host.png"],
  "attachmentNames": ["host.png"]
}
```

- `dir: "in"` — a peer's envelope off stdin; `peer` is the sender.
- `dir: "out"` — a console-sent message; `peer` is the target. Recorded ONLY after the
  daemon confirmed delivery (a failed send returns 502 and records nothing).
- `kind: "system"` (optional) — a console-generated note (slash verdicts); never
  delivered to the peer.
- `attachmentNames` (optional) — human names parallel to `attachments` (uploads keep
  the original basename).

## Verdicts

- `POST /api/send` → `200 { ok: true, message }` | `200 { ok, command, message }`
  (slash command; `ok` mirrors the daemon verdict) | `400` (validation) |
  `502 { ok: false, error }` (honest delivery failure, verbatim daemon reason).
- Fleet proxies degrade with `502 { error }` when the daemon is not discoverable or
  unreachable — the panel shows the daemon as down rather than pretending.

## SSE conventions

Both streams send `retry: 3000` and comment heartbeats (`: hb`) every 25 s; the fleet
pass-through preserves the daemon's own `id:`/`event:` framing (at-least-once, dedup
on the client per the fleet contract).
