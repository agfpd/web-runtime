// The reservation must commit BEFORE any external side effect. A crash in the
// delivery window leaves an unknown outcome, never permission to submit again.
// UUIDs are global to this console. No message content, cookies or tokens here.
import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { historyFilePath } from './history.ts'

export const CHAT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
type Outcome = 'unknown' | 'delivered' | 'rejected' | 'recorded'

export class SendReceipts {
  private db?: Database
  constructor(private env: NodeJS.ProcessEnv) {}

  private open() {
    if (this.db) return this.db
    const dir = dirname(historyFilePath(this.env))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, 'send-receipts.sqlite')
    const db = new Database(path, { create: true })
    chmodSync(path, 0o600)
    db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS sends (id TEXT PRIMARY KEY, peer TEXT NOT NULL, status TEXT NOT NULL, messageId INTEGER) WITHOUT ROWID')
    return this.db = db
  }

  claim(id: string, peer: string) {
    return this.open().query("INSERT OR IGNORE INTO sends(id,peer,status) VALUES (?,?,'unknown')").run(id, peer).changes === 1
  }

  finish(id: string, peer: string, status: Exclude<Outcome, 'unknown'>, messageId?: number) {
    this.open().query("UPDATE sends SET status=?, messageId=? WHERE id=? AND peer=? AND status='unknown'")
      .run(status, messageId ?? null, id, peer)
  }

  lookup(id: string, peer: string) {
    return this.open().query('SELECT status, messageId FROM sends WHERE id=? AND peer=?').get(id, peer) as
      { status: Outcome; messageId: number | null } | null
  }
}
