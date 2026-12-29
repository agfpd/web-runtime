interface Runtime {
  runtime: string
  status: string
  activity?: string
  model?: string
  warnings?: readonly string[]
}

export function runtimeColor(runtime: string): string
export function runtimeInk(runtime?: string): string
export function runtimeStateWord(rt: Runtime): string
export function runtimeWarnings(rt: Runtime): string[]
export function peerWarnings(peer: { personality: string; runtimes?: readonly Runtime[] }): string[]
export function glyphFor(rt: Runtime, description?: string): string
