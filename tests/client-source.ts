import { readFileSync } from 'node:fs'

// Unit fixtures inject their own DOM, timers and I/O. Select the units
// under test by name, independently of bundling and publication.
export function clientSource(...files: string[]): string {
  const read = (name: string) => readFileSync(new URL('../client/' + name, import.meta.url), 'utf8')
  if (!files.length) files = [...read('index.html').matchAll(/^@include (.+\.m?js)$/gm)].map(m => m[1]!)
  return files.map(file => read(file).replace(/^(?:import|export) \{.*\};?.*$/gm, '')).join('\n')
}
