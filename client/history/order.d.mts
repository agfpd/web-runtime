import type { LedgerMessage, LedgerStep, LedgerTurn } from './events.mjs'

type LedgerItem =
  | { kind: 'msg'; ref: number }
  | {
      kind: 'turn'
      turn: LedgerTurn
      ref: string
      steps: { step: LedgerStep; idx: number }[]
      first: number
      startsTurn: boolean
      endsTurn: boolean
    }

export function ledgerOrder(messages: readonly LedgerMessage[], turns: readonly LedgerTurn[]): LedgerItem[]
