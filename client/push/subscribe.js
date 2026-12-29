import { full, meta } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { receiptScope } from '../receipts/vault.js';
import { $ } from '../ui/dom.js';
import { ICON_BELL, ICON_BELL_OFF } from '../ui/icons.js';
export { endpointHash, localEndpoint, previewCapable, pushPost, pushStatus, pushSupported, subscriptionData, subscriptionPath };

// ── push-уведомления (боль владельца: «ответил ты или нет — не знаю, пока не зайду») ──
//
// Потолок платформы, который важно знать читателю: на iOS пуши живут ТОЛЬКО у
// установленной на домашний экран PWA — в обычной вкладке Safari `Notification`
// вообще undefined (поэтому feature-detect, иначе TypeError). В баннере видны лишь
// title и body: кнопок «разрешить/отклонить» там не бывает, тап ведёт в консоль.
const pushSupported = 'serviceWorker' in navigator && 'Notification' in window && 'PushManager' in window;

function pushStatus(message, enabled=false, enable=false, disable=enabled){
  const button=$('pushBtn');
  button.innerHTML=enabled ? ICON_BELL : ICON_BELL_OFF;
  button.title=message;
  button.setAttribute('aria-label','Notifications · '+message);
  button.dataset.state=enabled?'on':'off';
  $('pushState').textContent=message;
  $('pushEnable').hidden=!enable;
  $('pushDisable').hidden=!disable;
}
function subscriptionPath(action){
  return full ? '/api/push/'+({key:'key',enable:'subscribe',disable:'unsubscribe'})[action]
              : '/api/gate-push/'+action;
}
async function pushPost(action,data){
  const headers={'Content-Type':'application/json'};
  if(!full){
    headers['X-Owner']='1';
    headers['X-Session-Family']=receiptScope;
  }
  const abort=new AbortController();
  const timeout=setTimeout(()=>abort.abort(),12000);
  try{
    const result=await fetchJson(subscriptionPath(action),{
      method:'POST', headers, body:JSON.stringify(data), signal:abort.signal, redirect:'error',
    });
    return result.status===200 && result.body?.ok===true;
  }finally{clearTimeout(timeout)}
}
function subscriptionData(sub){
  const {endpoint,keys}=sub.toJSON();
  return {endpoint,keys};
}
function previewCapable(){
  return !full && meta?.gatePreview===1;
}
async function localEndpoint(reg){
  return endpointHash(await reg?.pushManager.getSubscription());
}
async function endpointHash(sub){
  if(!sub?.endpoint)return null;
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(sub.endpoint));
  return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
}
