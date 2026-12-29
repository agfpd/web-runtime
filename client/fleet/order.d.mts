export interface Peer {
  personality: string
  last_active_ms?: number
  runtimes?: readonly { runtime: string; status: string; activity?: string }[]
}
export interface Summary { busy: boolean; runtime?: string; since?: string; tool?: string; label?: string }
type Activity = (peer: string) => Summary | undefined

export function peerWork(peer: Peer, activity: Activity): Summary | undefined
export function peerActivityKey(peer: Peer, activity: Activity): number
export function peerCompare(a: Peer, b: Peer, activity: Activity): number
