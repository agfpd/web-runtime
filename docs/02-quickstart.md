# 02 — Quickstart

Requirements: an iapeer host (daemon ≥ a version with the `web` launch adapter),
[bun](https://bun.sh) on PATH.

```bash
# 1. Install the package — bin on PATH + runtime manifest
npx @agfpd/web-runtime

# 2. Give the owner the web face (operator-add, like telegram/voicetalk)
iapeer create <owner> --runtime web
#    optional: WEB_RUNTIME_PORT=9000 iapeer create <owner> --runtime web

# 3. The foundation hosts the console as the always-on session web-<owner>.
#    Check it:
web-runtime doctor --json      # run inside the owner's peer folder
curl -s http://127.0.0.1:8787/api/meta
```

Open `http://127.0.0.1:8787/` locally, or put your tunnel + auth gate in front of the
port for external access.

## Chatting

- Pick a peer in the sidebar, type, Enter. The message is delivered from the owner's
  web identity (`from-runtime=web`).
- A peer's reply addressed with `send_to_peer(<owner>, runtime="web")` appears in the
  open page live. Replies without `runtime="web"` go to the owner's default runtime
  (usually telegram) — the appended modality frame tells peers how to reach the
  console.

## Dev loop (from a source tree)

```bash
bun install
bun test && bun run typecheck
# sandbox run (any folder with a .iapeer/peer-profile.json of a natural peer):
bun src/cli.ts run --port 8787
```
