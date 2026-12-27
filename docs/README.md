# web-runtime documentation

web-runtime is the web presence-runtime of [iapeer](https://github.com/agfpd/iapeer):
the owner talks to the agent fleet from a browser — chat with any peer plus a live
fleet panel — as one more runtime of the owner's single identity (runtime id `web`).

- [01 — Overview](01-overview.md) — what it is, the two faces, the security model.
- [02 — Quickstart](02-quickstart.md) — install, connect the owner, first session.
- [03 — Configuration](03-configuration.md) — port, discovery, environment knobs.
- [04 — HTTP surface](04-http-surface.md) — the loopback API the client consumes.
- [05 — Owner dialog](05-dialog.md) — native Codex, notifications, transition and rollback.

## 0.22.12

The console updates [delivery incident cards](04-http-surface.md#delivery-incidents)
in place and distinguishes incomplete audit data from a silent monitor log.
These cards require the corresponding Fleet notices. On iapeer 0.4.175,
ordinary chat and optional assessment v1 continue to work without them.
