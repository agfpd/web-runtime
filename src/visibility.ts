// Evaluate recorded data only, never commands. Withhold entire fields, not
// matching substrings (which could still leave parts of a credential visible).
const source=/(?:\.iapeer\/|(?:IAPEER|AGENTS|CLAUDE)\.md\b|\.(?:env\b|netrc\b|npmrc\b|ssh\/)|(?:credentials|auth|secrets?)\.(?:json|toml|ya?ml)|(?:codex|claude)\/(?:sessions|projects)|\bprintenv\b|process\.env\b|security\s+find-\w+-password)/i
const envelope=/<\/?(?:iap|system|developer|analysis|reasoning|originalEnvelope|environment_context|attachments|user_instructions)\b|originalEnvelope|send_to_peer|mcp__iapeer|delivery-acceptance|system[_ -]?(prompt|instructions)|developer[_ -]?message|\brole["']?\s*:\s*["'](?:developer|system)|\[iap(?:eer)? (?:taskId|deliveryId|continuation|assessment)|\b(?:deliveryId|taskId|original_envelope)["\x27]?\s*[:=]|"type"\s*:\s*"(?:session_meta|turn_context|reasoning)"/i
const credential=/(?:\b(?:bearer|basic)\s+\S|--(?:password|token|api-key|secret|auth)\s+\S|(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|private[_-]?key|session[_-]?family|x-chat-id|access[_-]?key|client[_-]?secret|authorization[_-]?code|passphrase|webhook[_-]?key|x-auth)["']?\s*[:=]\s*\S|-----BEGIN [^-]*PRIVATE KEY|:\/\/[^/\s:@]+:[^/\s]+@|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|eyJ)[\w.-]{12,}|\b\d{6,12}:[\w-]{25,})/i
function plain(x:string){
  return x.replace(/\\+(?:u00([\da-f]{2})|x([\da-f]{2})|(["'/\\]))|%([\da-f]{2})/ig,(_,a,b,c,d)=>c??String.fromCharCode(parseInt(a||b||d,16)))
    .replace(/&lt;/ig,'<').replace(/&quot;/ig,'"').replace(/[\u200b-\u200f\ufeff]/g,'')
}
// Raw UTF-8 documents may be large and already decoded; avoid the chat
// envelope and escaped-log transformations when inspecting their bytes.
export function containsCredential(value:string){return credential.test(value)}
export function restricted(value:string){
  if(typeof value!=='string')return true
  const x=plain(value)
  return source.test(x)||envelope.test(x)||credential.test(x)
}
export function fields(input?:string,output?:string):{input?:string;output?:string;inputUnavailable?:'restricted';outputUnavailable?:'restricted'}{
  // A read of a private source may return unlabelled material.
  const privateRead=input!==undefined&&source.test(plain(input))
  return {
    ...(input!==undefined&&restricted(input)?{inputUnavailable:'restricted' as const}:{input}),
    ...(output!==undefined&&(privateRead||restricted(output))?{outputUnavailable:'restricted' as const}:{output})
  }
}
export function publicText(x:string){return restricted(x)?'[Restricted]':x}

// A real IAP message is not the surrounding delivery protocol. Strip only
// trailing transport IDs; never interpret embedded envelopes as more messages.
export function messageBody(text:string){
  return text.replace(/(?:\n\[iapeer (?:taskId|deliveryId)=[a-f0-9-]{36}\])+\s*$/i,'')
}
export function correspondence(text:string){
  return publicText(messageBody(text))
}
