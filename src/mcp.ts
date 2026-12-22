import {restricted} from './visibility.ts'

export type McpNames={mcpServer?:string;mcpTool?:string}
const unsafe=/(sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza|eyJ)[A-Za-z0-9_.-]{12,}|\.env\b|(?:AGENTS|IAPEER|CLAUDE)\.md\b|(?:secrets?|credentials|auth)\.(?:json|toml)\b|originalEnvelope|^(?:private_key|token|password|secret)[_.-][A-Za-z0-9_.-]{16,}$/i
export function identifier(value:unknown):value is string {
  return typeof value==='string' && /^[A-Za-z0-9_.-]{1,256}$/.test(value) && !unsafe.test(value) && !restricted(value)
}
export function mcpNames(server:unknown,tool:unknown):McpNames {
  if(tool==='send_to_peer'||tool==='IAP')return {}
  return {...(identifier(server)?{mcpServer:server}:{}),...(identifier(tool)?{mcpTool:tool}:{})}
}
// Only explicit namespaces or unambiguous fully-qualified calls. A bare
// underscore, JS source, input, label or result is never a namespace.
export function directMcp(name:string,namespace?:unknown):McpNames {
  if(typeof namespace==='string'&&namespace.startsWith('mcp__'))return mcpNames(namespace.slice(5),name)
  if(namespace||!name.startsWith('mcp__'))return {}
  const parts=name.split('__')
  return parts.length===3?mcpNames(parts[1],parts[2]):{}
}
