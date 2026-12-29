import { expect, test } from 'bun:test'
import { journalMessage, lastMsgId, messagesFor, recordLive, recordPage, refreshOutputRows } from '../client/history/journal.js'

test('a scoped page acknowledges a duplicate but stale output refresh cannot replace a newer row', () => {
  const peer = 'example'
  const reply = { peer, id:9, dir:'in', runtime:'codex', ts:'now', outputPending:true }
  expect(recordLive(reply)).toBe('tail')
  const seen = []
  expect(recordPage([reply, {peer,id:15}], row => seen.push(row.id))).toBe(1)
  expect(seen).toEqual([9,15])
  expect(recordLive({peer,id:4})).toBe('late')
  expect(recordLive(reply)).toBe('duplicate')
  const next = { ...reply, outputPending:false }
  expect(refreshOutputRows(peer, [reply], {messages:[next]})).toBe(true)
  expect(refreshOutputRows(peer, [reply], {messages:[]})).toBe(false)
  expect(journalMessage(peer,9)).toBe(next)
  messagesFor(peer).pop()
  expect(messagesFor(peer).map(row=>row.id)).toEqual([4,9,15])
  expect(lastMsgId).toBe(15)
})
