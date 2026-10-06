// Dependency-free equivalent of @agfpd/iapeer/install-signature. The signature
// gate belongs on the staged inode, BEFORE publishing either bin or manifest.
import { spawnSync } from 'child_process'

export interface InstallCommandResult {
  status: number | null
  error?: Error
  signal?: NodeJS.Signals | null
  stdout?: string | null
  stderr?: string | null
}

export type InstallCommandRunner = (
  command: string,
  args: string[],
  options: { encoding: 'utf8'; env: NodeJS.ProcessEnv; timeout?: number },
) => InstallCommandResult

export const defaultInstallRunner: InstallCommandRunner = (command, args, options) => spawnSync(command, args, options)

export interface SignatureOptions {
  /** Test seams, not environment-controlled bypasses. */
  platform?: NodeJS.Platform
  runner?: InstallCommandRunner
  env?: NodeJS.ProcessEnv
}

/** Preserve a valid signature (including its TCC identity). Only an invalid or
 * absent signature is repaired ad-hoc; signing success alone is NOT acceptance. */
export function ensureExecutableSignature(path: string, opts: SignatureOptions = {}): void {
  if ((opts.platform ?? process.platform) !== 'darwin') return
  const runner = opts.runner ?? defaultInstallRunner
  const env = opts.env ?? process.env
  const run = (args: string[], stage: string): InstallCommandResult => {
    let result: InstallCommandResult
    try {
      result = runner('/usr/bin/codesign', [...args, path], { encoding: 'utf8', env, timeout: 30_000 })
    } catch (e) {
      throw new Error(`self-install: codesign ${stage} failed for ${path}: ${e instanceof Error ? e.message : String(e)}`)
    }
    // A failed process launch/signal is not evidence of an invalid signature.
    if (result.error || result.signal || result.status === null) {
      throw new Error(`self-install: codesign ${stage} failed for ${path}: ${detail(result)}`)
    }
    return result
  }
  const verifyArgs = ['--verify', '--deep', '--strict']
  if (run(verifyArgs, 'verify').status === 0) return
  const sign = run(['--force', '--sign', '-'], 'repair')
  if (sign.status !== 0) {
    throw new Error(`self-install: codesign repair failed for ${path}: ${detail(sign)}`)
  }
  const verified = run(verifyArgs, 'reverify')
  if (verified.status !== 0) {
    throw new Error(`self-install: codesign reverify failed for ${path}: ${detail(verified)}`)
  }
}

function detail(result: InstallCommandResult): string {
  return result.error?.message || result.stderr?.trim() || result.stdout?.trim()
    || (result.signal ? `signal ${result.signal}` : `exit ${result.status}`)
}
