interface Notice {
  kind: string
  id?: string
  personality?: string
  runtime?: string
  errorType?: string
  model?: string
  count?: number
  lastMs?: number
  createdMs?: number
  revision?: number
}
interface Seen { count?: number; lastMs?: number; revision?: number }

export function isNotifierNotice(n: Notice): boolean
export function noticeKey(n: Notice): string
export function isDismissed(n: Notice, dismissed: Readonly<Record<string, Seen>>): boolean
