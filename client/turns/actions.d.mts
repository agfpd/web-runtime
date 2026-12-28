type State = 'done' | 'error' | 'unknown' | 'pending' | 'running'
type Heading = { icon: string; label: string }

export function actionIcon(name: string): string
export function actionCount(n: number, one: string, few: string, many: string): string
export function actionState(step: object, live?: boolean): State
export function helperView(text: string): { kind: string; name: string; label: string }
export function actionView(step: object, live?: boolean): Heading & { family: string; state: State }
export function localActivity(family: string): boolean
export function groupView(steps: readonly object[], live?: boolean): Heading
