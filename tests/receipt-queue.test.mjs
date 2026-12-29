import { expect, test } from 'bun:test'
import { activeAttempt, dismissAttempt, dropAttempt, hasAttempt, needsDeliveryCheck,
  pendingFor, pendingRecords, queueAttempt } from '../client/receipts/queue.js'

test('a failed local dismissal restores the exact receipt, not a copy or a newer send', () => {
  const lost = { peer:'blue', text:'same', chatId:'one', status:'unknown', originalFiles:[] }
  const live = { ...lost, chatId:'two', status:'sending' }
  queueAttempt(lost)
  queueAttempt(live)
  try {
    expect(dismissAttempt(lost, () => false)).toBe(false)
    expect(pendingFor('blue')[0]).toBe(lost)
    expect(hasAttempt(lost)).toBe(true)
    expect(needsDeliveryCheck('blue')).toBe(true)
    expect(activeAttempt('blue')).toBe('two')
    const saved = pendingRecords()
    expect(saved[0]).not.toHaveProperty('originalFiles')
    saved[0].status='delivered'
    expect(lost.status).toBe('unknown')
    expect(dismissAttempt(lost, () => true)).toBe(true)
    expect(needsDeliveryCheck('blue')).toBe(false)
    expect(pendingFor('blue')[0]).toBe(live)
  } finally {
    dropAttempt(lost)
    dropAttempt(live)
  }
})
