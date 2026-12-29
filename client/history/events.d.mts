export type LedgerMessage = { id: number; ts: string }
export type LedgerStep = { at?: number; kind?: string; tool?: string; text?: string }
export type LedgerTurn = {
  key: string
  startedAt: number
  inbound?: { at?: number; from: string; legacyIap?: boolean } | null
  seq?: number
  afterId?: number
  steps: readonly LedgerStep[]
}
type LedgerEvent =
  | { kind: 'msg'; ref: number; t: number; seq: number }
  | { kind: 'step'; turn: LedgerTurn; step: LedgerStep | null; idx: number; t: number; seq: number }

export function turnAnchorFrom(event: { afterId?: number }, fallback: number): number
export function stepTime(turn: { startedAt?: number }, step: LedgerStep, index: number): number
export function ledgerEvents(messages: readonly LedgerMessage[], turns: readonly LedgerTurn[]): LedgerEvent[]
