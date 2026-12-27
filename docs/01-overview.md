# 01 — Overview

`web-runtime` is the web presence-runtime of iapeer, the fourth `*-runtime` after
telegram, notifier and voicetalk. It gives the fleet OWNER (a human, `natural` peer) a
browser console as one more runtime of the same identity — runtime id `web`.

## Two faces, one process

`web-runtime run` is a long-running router (foundation adapter `kind:'router'`) that
serves a single loopback HTTP surface:

1. **Chat.**
   - *Inbound (owner → fleet):* Web uses the registered owner's CLI identity.
     An ordinary message to a managed Codex is native input. The core, not the
     browser, decides the route. Older sessions and other supported engines
     use the explicit [IAP compatibility path](05-dialog.md).
   - *Outbound (fleet → owner):* public Codex root replies arrive via a separate
     cursor independently of activity monitoring. The daemon also delivers envelopes addressed to the
     owner's web face into this process's STDIN (the supervisor-hosted session
     `web-<owner>`); the console parses them (CDATA-aware, read-both codec port) and
     pushes them to connected browser pages over SSE. History is durable: a JSONL
     append log under `<IAPEER_ROOT>/runtimes/web/history/` (tail loaded on boot, ids
     continue across restarts); the in-memory ring only backs live fan-out.
2. **Fleet panel.** Loopback pass-through proxies of the daemon Fleet API:
   `/api/fleet/snapshot` and `/api/fleet/events` (SSE). The client follows the fleet
   contract obligations: the snapshot is the state, events are re-fetch hints,
   unknown event kinds and fields are ignored.

## Security model

- Binds `127.0.0.1` only — hard invariant (`constants.BIND_HOST`), not configuration.
- External exposure is the operator's tunnel + auth gate (e.g. Cloudflare Tunnel +
  Access) forwarding to the loopback port. The package itself never listens beyond
  loopback and never handles perimeter auth.
- Local requests are the owner's by definition — the same trust class as the daemon's
  tokenless loopback surface (same host, same uid).
- No sender-guard (same decision as voicetalk): the console is a single local
  endpoint of the owner; any fleet peer may answer into it.

## Contract surfaces (layer 2 of the presence-runtime contract)

- `npx @agfpd/web-runtime` — idempotent self-install: compiled `web-runtime` bin on
  PATH + runtime manifest at `<IAPEER_ROOT>/runtimes/web/runtime.json` (operator-add:
  no `peers[]`).
- `web-runtime self-config` — per-peer hook (foundation-invoked at `iapeer create`):
  merges `interfaces.web = { port? }` from `WEB_RUNTIME_PORT`, preserving the
  foundation-provisioned identity.
- `web-runtime run` — the router loop (this document).
- `web-runtime doctor` — self-diagnostics.

The foundation half (launch adapter `web`, INFRA_RUNTIMES, RUNTIME_PACKAGES) lives in
the iapeer core, mirroring the voicetalk precedent.
