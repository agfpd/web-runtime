# 03 — Configuration

## Console port

Resolution order (first hit wins):

1. `--port <n>` flag on `web-runtime run` (also reachable via the foundation's
   per-peer `launch.env` extra args).
2. `WEB_RUNTIME_PORT` environment variable.
3. `interfaces.web.port` in the peer profile (set at `iapeer create` time via
   `WEB_RUNTIME_PORT`, or later with `web-runtime interface --port <n>`).
4. Default `8787`.

Valid range: 1024–65535. The bind host is always `127.0.0.1` (invariant).

## Daemon discovery

The fleet proxy reads `<IAPEER_ROOT>/state/iapeer/router.json` per request. A daemon
advertising `"fleet": 1` is used at its `tcp` origin; anything else degrades the panel
honestly (502 with a reason) while chat delivery (via the `iapeer` CLI) keeps working.

`IAPEER_ROOT` env overrides the root (default `~/.iapeer`) — same contract as the
foundation.

## Environment knobs

| Variable | Meaning | Default |
|---|---|---|
| `WEB_RUNTIME_PORT` | console port (see order above) | `8787` |
| `WEB_RUNTIME_IAP_BIN` / `IAP_BIN` | the `iapeer` binary used for chat delivery | `iapeer` |
| `WEB_RUNTIME_IAP_SEND_TIMEOUT_MS` | timeout for a legacy IAP send; dialog CLI has its own deadlines | `60000` |
| `WEB_RUNTIME_FRAME` | `1` appends the legacy reply hint; omitted or `0` sends no hint, including after upgrades | disabled |
| `WEB_RUNTIME_FFMPEG` | Absolute path to a trusted FFmpeg 8+ binary for video posters; `0` disables. No PATH lookup. | first installed in /opt/homebrew/bin, /usr/local/bin, /usr/bin |
| `WEB_RUNTIME_MAX_UPLOAD_MB` | per-file upload cap (≤20 files/message) | `50` |
| `WEB_RUNTIME_ACTIVITY_POLL_MS` | transcript tail cadence per watched peer | `500` |
| `WEB_RUNTIME_ACTIVITY_SCAN_MS` | panel summary scan cadence (all peers, stat-only) | `2000` |
| `WEB_RUNTIME_PANELOG_BUSY_MS` | pane-log mtime age counted as "busy" | `4000` |
| `WEB_RUNTIME_CODEX_WINDOW_MS` | codex rollout scan window | 6h |
| `WEB_RUNTIME_ACTIVITY_BODY_CAP` | per-event cap on tool input/result bodies | `32768` |
| `WEB_RUNTIME_IAPEER_BIN` | binary for the `live-runtime` verb | `iapeer` |
| `WEB_RUNTIME_VOICE_ENDPOINT` | voice provider override (else `voice-provider.json`) | discovery |
| `WEB_RUNTIME_VOICE_TIMEOUT_MS` | voice provider request timeout | `60000` |
| `WEB_RUNTIME_TTS_LIMIT` | max chars for sync TTS | `2000` |
| `WEB_RUNTIME_PUSH_SUBJECT` | VAPID contact URI for newly generated Web Push keys | built-in package contact |
| `IAPEER_BEARER_TOKEN` | daemon bearer, forwarded on fleet requests | — |
| `IAPEER_ROOT` | iapeer root override | `~/.iapeer` |
| `IAPEER_BIN_DIR` | self-install bin dir override | `~/.local/bin` |

## Console state (all under `<IAPEER_ROOT>/runtimes/web/`, 0700/0600)

| Path | What |
|---|---|
| `history/messages.jsonl` (+`.1`) | durable chat history (rotated append log) |
| `history/turns.jsonl` (+`.1`) | completed activity/IAP turns (rotated append log) |
| `history/dialog.sqlite`, `history/send-receipts.sqlite` | private dialog cursors, projection commitments, unconfirmed outgoing rows and send claims; preserve across upgrades |
| `inbox/YYYY-MM/` | files uploaded from the browser (attachment sources) |
| `settings.json` | per-peer console settings (`/activity` toggle) |
| `vapid.json` | generated Web Push key pair, including the private key (0600) |
| `push-subscriptions.jsonl` (+`.1`) | browser subscription endpoints and encryption material (0600) |

The history query window is bounded to the latest 5000 messages and 2000 turns
across peers. Messages rotate at 32 MiB and turns at 64 MiB (one previous file is
kept). Pagination traverses the retained query window, not every byte in rotated
files. Removing or changing VAPID keys can invalidate existing push subscriptions.

## interfaces.web

The peer-profile passport section this runtime owns:

```json
{ "interfaces": { "web": { "port": 8787 } } }
```

Opaque to the foundation; nothing else is stored there. Perimeter auth, TLS,
hostnames — deliberately NOT here: they belong to the operator's tunnel layer.

## Optional reply feed for a separate access gateway

Disabled unless the operator sets `WEB_RUNTIME_GATE_PUSH_SOCKET` in the router
environment. Use a dedicated, canonical absolute path of at most 100 bytes under
an existing private directory owned by the service user (0700). Reserve that
name, its `.owner` marker and `.owner.<random-id>` hard link exclusively for
this service (all 0600). The filesystem must support hard links to Unix sockets.
The link pins the socket across reboot even if the device number changes.
Startup still requires a dead owner PID and a refused connection. Legacy
markers without a link require the original device number; if that changed,
stop the service and verify ownership manually before moving stale files aside.
The trust boundary is the local OS account, not a browser credential. Never
mount the socket in an HTTP proxy, tunnel or other web surface.

A gateway running under that account can read `GET /api/gate-push/events`
with Host `localhost` over this Unix socket only. SSE events carry a live
message id and peer, not text, topic, attachments or history. There is no replay.
The gateway must filter peers, check the device grant for each notification,
restrict destinations and maintain its own subscriptions. This feature neither
changes the console's VAPID key nor registers any device. An unavailable socket
disables the feed, not the console. On a hard restart the service checks the
owner marker, process liveness and socket before reclaiming a stale endpoint.
If ownership cannot be proved, inspect the files with the service stopped.

The same client requires an explicit access profile from `/api/meta`.
The full console supplies `console-v1`; a compatible gateway pins the client's
bytes, supplies its authentication adapter and `gate-v1` profile, and must
enforce all privileges on the server. Only that gateway serves `gate-sw.js`.
The two origins retain separate login state, workers and push permissions.

Only after per-device opt-in may the gateway request a plain-text excerpt via
the same private socket (GET /api/gate-push/preview/{id}). Only recently emitted
replies still in memory qualify (15 seconds, two lines, 160 code points).
Never proxy or log this response. The gateway must encrypt the preview and
revalidate its revocable grant against the authenticated browser before display.
The excerpt can include sensitive reply content; disable it on shared devices.

The Gate worker accepts legacy v2 previews and v3 notifications with a
random per-notification locator. It reports only a fixed outcome code and
locator to the gateway. A click uses a window message or, on cold start,
a fragment containing just the locator. The gateway must authenticate and
bind resolution to the subscription, enforce expiry and single use, and
return an allowed peer. Neither the locator nor the preview grant is a login.
Notifications queued before this change have no route. Update both halves
together, retaining the same worker URL, scope, keys and subscription.

An ordinary reply can supply its visible message text even when files are
attached. The preview code checks only whether attachments exist. It does
not read their paths, names or contents. HTTP(S) link tokens are omitted
before truncation. A path-like token stops the excerpt; ambiguous names
can reduce it to preceding complete sentences. When no suitable text
remains, the preview uses “Вложение” (attachment) or “Новое сообщение”
(new message). This filtering is not a guarantee that ordinary prose is
free of sensitive information.

The peer name and even these fixed labels require the same preview consent.
Without a valid preview, or if the worker cannot confirm the grant (including
revocation, a network error or the three-second check timeout), it shows
only “iapeer” / “New reply”. A late response cannot upgrade that notification.
An unavailable excerpt is diagnosed on the private socket via X-Preview-Reason;
this differs from a failed display-time grant check.
