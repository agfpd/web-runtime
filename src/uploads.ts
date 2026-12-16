// Browser → fleet attachments: uploaded files land in the console's INBOX dir
// (<IAPEER_ROOT>/runtimes/web/inbox/YYYY-MM/, 0700 dirs / 0600 files — the same
// privacy class as the telegram bridge inbox), then travel to the peer as absolute
// paths via `iapeer send --attachment` (docs 10). The saved name is sanitized: the
// original basename survives for the recipient's benefit, path separators and
// control characters do not.

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createHash, randomUUID } from 'crypto'
import { RUNTIME } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'

export function inboxDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'runtimes', RUNTIME, 'inbox')
}

const MAX_NAME_LENGTH = 80

// Control characters (C0 + DEL) — stripped from uploaded names.
const CONTROL_CHARS_RE = new RegExp('[\\u0000-\\u001f\\u007f]', 'g')

/** Keep the human-meaningful basename, drop everything dangerous: separators, control
 *  chars, leading dots (dotfiles / traversal). Preserves the extension on truncation. */
export function sanitizeFilename(name: string): string {
  const base = String(name).split(/[\\/]/).pop() ?? ''
  const cleaned = base.replace(CONTROL_CHARS_RE, '').replace(/^[.\s]+/, '').trim()
  if (!cleaned) return 'file'
  if (cleaned.length <= MAX_NAME_LENGTH) return cleaned
  const dot = cleaned.lastIndexOf('.')
  if (dot > 0 && cleaned.length - dot <= 12) {
    const ext = cleaned.slice(dot)
    return `${cleaned.slice(0, MAX_NAME_LENGTH - ext.length)}${ext}`
  }
  return cleaned.slice(0, MAX_NAME_LENGTH)
}

export interface SavedUpload {
  path: string
  name: string
  sha256?: string
  bytes: number
}

/** Persist one uploaded file into the inbox; returns its absolute path (what the
 *  `--attachment` flag and the recorded message carry). */
export async function saveUpload(file: File, env: NodeJS.ProcessEnv = process.env): Promise<SavedUpload> {
  const name = sanitizeFilename(file.name || 'file')
  const now = new Date()
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const dir = join(inboxDir(env), month)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-${name}`)
  const bytes = Buffer.from(await file.arrayBuffer())
  writeFileSync(path, bytes, { mode: 0o600 })
  return { path, name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}
