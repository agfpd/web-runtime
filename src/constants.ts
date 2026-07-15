// Shared constants for the web runtime PACKAGE-FACING contract surface
// (manifest / self-install / self-config). Kept tiny and dependency-free so the
// contract modules can import it without pulling in the console server run-loop.

import pkg from '../package.json'

/** The runtime id this package implements — the namespace folder under
 *  ~/.iapeer/runtimes/<runtime>/ AND the manifest's `runtime` field. Matches the
 *  foundation's NATURAL_RUNTIMES entry ('web' is already declared there) and the
 *  INFRA_RUNTIMES / adapter entry the foundation half adds. */
export const RUNTIME = 'web'

/** The package version — single source of truth is package.json (bundled into the
 *  compiled bin by `bun build --compile`, and read from disk under `bun src/cli.ts`).
 *  Stamped into the runtime manifest (foundation reads it for `iapeer status` and
 *  `update-runtime` version-gating vs npm-latest). Bumping package.json is enough. */
export const VERSION: string = pkg.version

/** The launcher binary name placed on PATH — `<runtime>-runtime`. Mirrors the
 *  foundation's INFRA_RUNTIME_DEFAULT_BIN.web and the web adapter's buildArgv
 *  fallback (`web-runtime`). */
export const BIN_NAME = `${RUNTIME}-runtime`

/** The unscoped npm package name — the per-package subdir id for the on-host docs
 *  convention (`<IAPEER_ROOT>/docs/<PACKAGE_NAME>/`). The scope is stripped
 *  (`@agfpd/web-runtime` → `web-runtime`). Single source of truth is package.json. */
export const PACKAGE_NAME: string = pkg.name.split('/').pop() ?? pkg.name

/** Peer-name grammar — identical to the IAP/foundation ecosystem. */
export const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/

export const IAPEER_DIR = '.iapeer'
export const PEER_PROFILE_FILE = 'peer-profile.json'

/** Default console port. Deliberately NOT the daemon's 8765/8766 neighbourhood
 *  collision-wise — free on a stock install; configurable per peer (see cli.ts
 *  resolvePort: --port flag > WEB_RUNTIME_PORT env > interfaces.web.port > this). */
export const DEFAULT_PORT = 8787

/** The console binds LOOPBACK ONLY — a hard product invariant, not a config knob.
 *  The console is a door into the whole fleet; the only external exposure is an
 *  operator-managed tunnel with its own auth in front of this loopback port. */
export const BIND_HOST = '127.0.0.1'

/** IAP protocol bounds (docs 10 — Messaging): message body / topic caps enforced
 *  on the browser input before the daemon would refuse them. */
export const MESSAGE_LIMIT = 16000
export const TOPIC_LIMIT = 200

/** IAP attachment count cap (docs 10 — send_to_peer maxItems). */
export const ATTACHMENT_LIMIT = 20

/** Per-file upload cap for browser → peer attachments. Deliberately generous (the
 *  console is an owner-only loopback surface); override via WEB_RUNTIME_MAX_UPLOAD_MB. */
export function uploadMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const mb = Number(env.WEB_RUNTIME_MAX_UPLOAD_MB ?? '') || 50
  return Math.max(1, Math.floor(mb)) * 1024 * 1024
}
