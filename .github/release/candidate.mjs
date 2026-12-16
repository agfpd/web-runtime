// No tag, signature, network dispatch or release authority.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pack } from './pack.mjs'

const [commit, tag, dest, ...extra] = process.argv.slice(2)
assert(dest && !extra.length, 'usage: candidate FULL_COMMIT vX.Y.Z NEW_DIRECTORY')
const work = mkdtempSync(join(tmpdir(), 'web-candidate-'))
try {
  const { archive, filename } = pack(work, commit, tag)
  const data = readFileSync(archive)
  const sha256 = createHash('sha256').update(data).digest('hex')
  const manifest = { commit, tag, filename, sha256, node: process.version, zlib: process.versions.zlib }
  mkdirSync(dest, { mode: 0o700 })
  writeFileSync(join(dest, filename), data, { mode: 0o600, flag: 'wx' })
  writeFileSync(join(dest, 'candidate.json'), JSON.stringify(manifest) + '\n', { mode: 0o600, flag: 'wx' })
  console.log(resolve(dest, filename), sha256)
} finally {
  rmSync(work, { recursive: true, force: true })
}
