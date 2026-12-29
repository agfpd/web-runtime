import { gateLocked } from './gate.js';
export { digestHex, fetchJson, readGeneration, transportFailure };

function transportFailure(e,signal){
  if(signal?.reason?.name==='TimeoutError'||e?.name==='TimeoutError')return 'timeout';
  if(signal?.aborted||e?.name==='AbortError')return 'aborted';
  return 'network';
}

let readGeneration=0;
window.addEventListener('gate-suspend',()=>readGeneration++);
async function fetchJson(path, opts) {
  const startedIn=readGeneration;
  const phase=window.gateReady!==true?null:path==='/api/upload-commit'?(opts.headers['X-Upload-Kind']==='file'?'file':'photo'):path==='/api/send-files'?'file':path==='/api/send'?(opts?.body instanceof FormData?'photo':'text'):
    path==='/api/voice/stt'?'voice':path.startsWith('/api/send-status?')?'receipt':null;
  const start=performance.now();
  // Bound reads, including a stalled response body. Never retry a mutation.
  const read = !opts?.method || opts.method === 'GET';
  const controller = read ? new AbortController() : null;
  const timer = read ? setTimeout(() => controller.abort(new DOMException("Deadline","TimeoutError")), 12000) : null;
  const abortRead=()=>controller.abort();
  let res, text;
  try {
    if(phase==='photo')window.gateHealth(phase,'started',0);
    if(read&&opts?.signal){
      if(opts.signal.aborted)return {status:0,body:{}};
      opts.signal.addEventListener('abort',abortRead,{once:true});
    }
    res = await fetch(path, read ? { ...opts, signal: controller.signal } : opts);
    text = await res.text();
  } catch (e) {
    if(phase)window.gateHealth(phase,transportFailure(e,controller?.signal||opts?.signal),performance.now()-start);
    if (!read) throw e;
    return { status: 0, body: { error: 'connection unavailable' } };
  } finally { clearTimeout(timer); if(read)opts?.signal?.removeEventListener('abort',abortRead); }
  if(read&&(gateLocked()||startedIn!==readGeneration))return {status:0,body:{}};
  if(phase)window.gateHealth(phase,res.status,performance.now()-start);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Не-JSON ответ = тело пришло НЕ от нашего сервера (страница ошибки edge'а
    // туннеля и т.п.). Сырой HTML в интерфейс не вываливаем — короткий честный
    // текст + статус; полное тело оставляем в консоли браузера для разбора.
    console.warn('non-JSON response', res.status);
    body = { error: 'server returned a non-JSON response (HTTP ' + res.status + ') — details in the browser console' };
  }
  return { status: res.status, body };
}

async function digestHex(value) {
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
}
