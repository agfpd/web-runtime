// npx-self-install — the package's self-deploy. `npx @agfpd/web-runtime` (a bare,
// no-subcommand invocation — the foundation's defaultNpxRunner runs `npx -y <pkg>`
// with NO args) IDEMPOTENTLY:
//   (a) puts an executable `web-runtime` on PATH (a self-contained `bun build
//       --compile` snapshot — decoupled from the npm-cache source dir, which GC's),
//   (b) writes the runtime manifest at <IAPEER_ROOT>/runtimes/web/runtime.json.
//
// This is the npx↔foundation seam: after this, `iapeer create <owner> --runtime web`
// resolves the launcher on PATH (provisionPeer refuses a crash-looper if it is
// missing), bakes its abs path into the always-on plist (WEB_RUNTIME_BIN), and runs
// the per-peer self-config hook the manifest declares. Two ordering invariants: the
// manifest lands under the RIGHT root (manifest.ts resolves IAPEER_ROOT from env),
// and the bin is on PATH BEFORE provision (this runs first).
//
// Bin placement: IAPEER_BIN_DIR override → else ~/.local/bin (the standard user-bin,
// same home as the foundation's `iapeer`, and on the launchd-minimal PATH the plist
// bakes). Overwriting a legacy ~/.local/bin/web-runtime symlink with a real compiled
// bin is INTENDED (the package owns this path); a sandbox proof sets IAPEER_BIN_DIR
// so a test never touches the real ~/.local/bin.

import { randomUUID } from 'crypto'
import { chmodSync, copyFileSync, mkdirSync, renameSync, rmSync, statSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, resolve } from 'path'
import { BIN_NAME, PACKAGE_NAME } from './constants.ts'
import { scaffoldHostDocs, type HostDocsResult } from './hostDocs.ts'
import { buildManifest, resolveIapeerRoot } from './manifest.ts'
import { publishInstallPair } from './installPair.ts'
import { defaultInstallRunner, ensureExecutableSignature, type InstallCommandRunner } from './installSignature.ts'

export { BIN_NAME }

export interface SelfInstallOptions {
  env?: NodeJS.ProcessEnv
  /** The cli.ts source entry to compile (default: this module's sibling cli.ts). When
   *  it is not a real .ts file on disk (running FROM a compiled bin), self-install
   *  falls back to copying the running executable instead of recompiling. */
  sourceEntry?: string
  /** The running interpreter / compiled bin (default process.execPath). When the
   *  source path is real and this is `bun`, it is the compiler we invoke. */
  execPath?: string
  /** On-host docs source dir. Default: `<package-root>/docs` derived from
   *  `sourceEntry` (`<pkg>/src/cli.ts` → `<pkg>/docs`). Missing (e.g. running from a
   *  compiled bin with no source tree) → soft-skip, never fails the install. */
  docsSource?: string
  /** Injectable process/platform seams for isolated compile + signing tests. */
  runner?: InstallCommandRunner
  platform?: NodeJS.Platform
  /** Synchronous publication fault seam for tests; no environment bypass. */
  publishRename?: typeof renameSync
}

export type SelfInstallBinMode = 'compiled' | 'copied-self'

export interface SelfInstallResult {
  binPath: string
  manifestPath: string
  binMode: SelfInstallBinMode
  root: string
  binDir: string
  /** On-host docs scaffolding verdict (best-effort; never blocks the install). */
  docs: HostDocsResult
}

/** Resolve the bin dir: IAPEER_BIN_DIR override → else ~/.local/bin. */
export function resolveBinDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.IAPEER_BIN_DIR?.trim()
  if (override) return override
  const home = env.HOME?.trim() || homedir()
  if (!home) throw new Error('cannot resolve home directory for the bin dir')
  return join(home, '.local', 'bin')
}

/** True when `path` is a real .ts source file we can `bun build --compile`. */
function isCompilableSource(path: string | undefined): path is string {
  if (!path || !path.endsWith('.ts')) return false
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Is `execPath` a bun interpreter (so `<execPath> build` works)? When running
 *  `bun src/cli.ts`, process.execPath IS the bun binary (basename `bun`). A compiled
 *  web-runtime has basename `web-runtime` → NOT bun → we must not call `<it> build`
 *  (it would be `web-runtime build …`), so we fall back to copy-self. */
function isBunInterpreter(execPath: string): boolean {
  const base = execPath.split('/').pop() ?? execPath
  return base === 'bun' || base === 'bun-debug'
}

/**
 * Self-install: place the launcher on PATH + write the manifest. IDEMPOTENT — a
 * repeat run leaves a valid executable and a byte-identical manifest. Signature
 * failures and synchronous publication errors preserve/restore the previous pair.
 * This is not a crash-atomic transaction across two paths.
 */
export function selfInstall(opts: SelfInstallOptions = {}): SelfInstallResult {
  const env = opts.env ?? process.env
  const sourceEntry = opts.sourceEntry ?? join(import.meta.dir, 'cli.ts')
  // `<pkg>/docs` from the source entry's package root (`<pkg>/src/cli.ts` → `<pkg>/docs`).
  const docsSource = opts.docsSource ?? join(dirname(sourceEntry), '..', 'docs')
  const execPath = opts.execPath ?? process.execPath
  const runner = opts.runner ?? defaultInstallRunner
  const binDir = resolveBinDir(env)
  const binPath = join(binDir, BIN_NAME)

  // Fail closed BEFORE any write/process: a sandbox must isolate BOTH surfaces.
  if ((env.IAPEER_TEST_SANDBOX === '1' || process.env.IAPEER_TEST_SANDBOX === '1') && (
    resolve(binDir) === join(homedir(), '.local', 'bin')
    || resolve(resolveIapeerRoot(env)) === join(homedir(), '.iapeer')
  )) {
    throw new Error('self-install: refusing real host bin/root under IAPEER_TEST_SANDBOX=1 — set IAPEER_BIN_DIR and IAPEER_ROOT')
  }
  mkdirSync(binDir, { recursive: true, mode: 0o755 })

  // Build to a sibling tmp in the SAME dir (rename is atomic only within one FS), then
  // chmod +x, verify/repair signing, THEN rename. Signature failure leaves the old
  // bin AND manifest untouched. A legacy symlink is replaced, not followed.
  const tmp = `${binPath}.tmp.${process.pid}.${randomUUID()}`
  let binMode: SelfInstallBinMode
  let manifestPath: string

  try {
    if (isCompilableSource(sourceEntry) && isBunInterpreter(execPath)) {
      // PRIMARY path: running under bun from the package source (npx → bin → bun cli.ts).
      // Compile a self-contained snapshot so the installed bin does not depend on the
      // npm cache (GC'd) or the source tree. The client.html is bundled in via Bun's
      // text import, so the compiled bin serves the UI with no source tree on disk.
      // Bun does not discover Worker URLs during compilation. Keep the CLI
      // first; only the package entry needs the sibling worker in the image.
      const entries = [sourceEntry]
      if (sourceEntry === join(import.meta.dir, 'cli.ts')) entries.push(join(import.meta.dir, 'previewWorker.ts'))
      const r = runner(execPath, ['build', '--compile', '--outfile', tmp, ...entries], {
        encoding: 'utf8',
        env,
      })
      if (r.error || r.signal || (r.status ?? 1) !== 0) {
        throw new Error(
          `self-install: bun build --compile failed: ${(r.error?.message || r.stderr || r.stdout || (r.signal ? `signal ${r.signal}` : `exit ${r.status}`)).trim()}`,
        )
      }
      binMode = 'compiled'
    } else {
      // FALLBACK: running from an already-compiled bin (no .ts source / execPath is not
      // bun). Re-assert the install by copying the running executable into binDir.
      copyFileSync(execPath, tmp)
      binMode = 'copied-self'
    }

    chmodSync(tmp, 0o755)
    ensureExecutableSignature(tmp, { runner, platform: opts.platform, env })
    manifestPath = publishInstallPair(tmp, binPath, buildManifest(binPath), env, opts.publishRename)
  } finally {
    // Includes partial compile/copy, chmod, signing and rename failures. No .dead
    // artifacts; unique names prevent one attempt from deleting another's stage.
    rmSync(tmp, { force: true })
  }

  // On-host docs — stage this version's public docs to <root>/docs/web-runtime/.
  // Best-effort: scaffoldHostDocs already soft-skips missing source / copy errors; the
  // try/catch additionally swallows the fail-closed sandbox guard so a docs problem can
  // NEVER fail the install (bin + manifest are the install contract, docs are a bonus).
  let docs: HostDocsResult
  try {
    docs = scaffoldHostDocs(PACKAGE_NAME, docsSource, env)
  } catch (e) {
    docs = {
      copied: false,
      dest: join(resolveIapeerRoot(env), 'docs', PACKAGE_NAME),
      reason: e instanceof Error ? e.message : String(e),
    }
  }

  return { binPath, manifestPath, binMode, root: resolveIapeerRoot(env), binDir, docs }
}
