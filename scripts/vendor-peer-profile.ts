// Vendored core peer-profile patch API (iapeer decision 05.11.2026, agreed with boris):
// the core is a DEV dependency only — its full graph must not ship in the runtime.
// We bundle the one leaf module (node builtins only) into vendor/peer-profile.js and
// record provenance (core spec + resolved commit + bundle sha256).
//
//   bun scripts/vendor-peer-profile.ts           regenerate bundle + provenance
//   bun scripts/vendor-peer-profile.ts --check   CI: rebuild, byte-compare, verify provenance
import { createHash } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const root = join(import.meta.dir, '..')
const ENTRY = 'node_modules/@agfpd/iapeer/src/identity/patchPeerProfile.ts'
const OUT = join(root, 'vendor/peer-profile.js')
const PROV = join(root, 'vendor/peer-profile.provenance.json')
const check = process.argv.includes('--check')

const fail = (msg: string): never => { console.error(`vendor-peer-profile: ${msg}`); process.exit(1) }
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

function build(outfile: string): Buffer {
  const r = Bun.spawnSync(['bun', 'build', ENTRY, '--target', 'bun', '--outfile', outfile], { cwd: root, stderr: 'pipe', stdout: 'pipe' })
  if (r.exitCode !== 0) fail(`bun build failed: ${r.stderr.toString()}`)
  const out = readFileSync(outfile)
  // The bundle must stay a leaf: node builtins only, never the core's package graph.
  for (const m of out.toString().matchAll(/^import .* from "([^"]+)";$/gm)) {
    if (!['fs', 'path', 'crypto'].includes(m[1]!)) fail(`bundle imports non-builtin "${m[1]}"`)
  }
  return out
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const spec: string = pkg.devDependencies?.['@agfpd/iapeer'] ?? fail('@agfpd/iapeer devDependency missing')
if (pkg.dependencies?.['@agfpd/iapeer']) fail('@agfpd/iapeer must not be a production dependency')
const corePkg = JSON.parse(readFileSync(join(root, 'node_modules/@agfpd/iapeer/package.json'), 'utf8'))
const commit = spec.match(/#([0-9a-f]{40})$/)?.[1] ?? null

const tmp = mkdtempSync(join(tmpdir(), 'vendor-peer-profile-'))
try {
  const fresh = build(join(tmp, 'peer-profile.js'))
  const prov = {
    source: '@agfpd/iapeer/src/identity/patchPeerProfile.ts',
    core_spec: spec,
    core_version: corePkg.version,
    core_commit: commit,
    bun: Bun.version,
    bundle_sha256: sha256(fresh),
  }
  if (check) {
    const vendored = readFileSync(OUT)
    if (!vendored.equals(fresh)) fail('vendor/peer-profile.js differs from a fresh build of the pinned core — regenerate')
    const recorded = JSON.parse(readFileSync(PROV, 'utf8'))
    for (const k of Object.keys(prov) as (keyof typeof prov)[]) {
      if (recorded[k] !== prov[k]) fail(`provenance ${k}: recorded ${recorded[k]} != actual ${prov[k]}`)
    }
    console.log(`vendor-peer-profile: OK ${prov.bundle_sha256} from ${spec}`)
  } else {
    writeFileSync(OUT, fresh)
    writeFileSync(PROV, `${JSON.stringify(prov, null, 2)}\n`)
    console.log(`vendor-peer-profile: wrote ${prov.bundle_sha256} from ${spec}`)
  }
} finally { rmSync(tmp, { recursive: true, force: true }) }
