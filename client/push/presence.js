import { gateLocked } from '../connection/gate.js';
import { allowed, full, meta } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { hasHistory } from '../history/pages.js';
import { present } from '../navigation/screens.js';
import { selectedPeer } from '../navigation/select.js';
import { endpointHash, localEndpoint, pushSupported } from './subscribe.js';
import { receiptScope } from '../receipts/vault.js';
import { $, chatLog, installedApp } from '../ui/dom.js';
import { ICON_BELL, ICON_BELL_OFF } from '../ui/icons.js';
export { closePeerPush, deviceHash, isPushId, peerPushCapable, pushChanged, refreshDevice, rememberPushChoice };

// Replies: mute is per subscription. A document can only attest to its
// own visible chat, and never by changing the read cursor or the scroll.
const peerPush=$('peerPush'),peerToggle=$('peerNotifications');
const viewTab=crypto.randomUUID?.().replaceAll('-','');
const isPushId=s=>typeof s==='string'&&/^[a-f0-9]{32}$/.test(s);
let viewSeq=0,device=null,deviceRead=0,deviceReading=false,deviceStatus='',viewPeer='',viewCheck=0;
let viewPaused=false,viewAway=false,pushChannel;
const pendingMutes=new Map();
const muteKey=(info,peer)=>info.subscriptionId+':'+peer;
const peerPushCapable=()=>full?meta?.pushDialog===1:meta?.gateDialog===1&&meta.gatePush===true;
function deviceAllowed(){
  return peerPushCapable()&&!viewPaused&&!viewAway&&!document.hidden&&!gateLocked()&&navigator.onLine!==false&&
    !!receiptScope&&(full||window.gateReady===true&&receiptScope===meta.sessionFamily&&
      (!window.gateVerifiedFamily||window.gateVerifiedFamily===receiptScope));
}
async function deviceHash(){
  const reg=await navigator.serviceWorker?.getRegistration?.('/');
  return localEndpoint(reg);
}
async function devicePost(action,data,family,keepalive=false){
  const headers={'Content-Type':'application/json','X-Owner':'1'};
  if(!full)headers['X-Session-Family']=family;
  const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),action==='view'?3500:8000);
  try{
    const r=await fetch((full?'/api/push/':'/api/gate-push/')+action,{
      method:'POST',cache:'no-store',priority:'low',redirect:'error',headers,keepalive,
      body:JSON.stringify(data),signal:ctl.signal,
    });
    return {status:r.status,body:r.status===200&&action!=='view'?await r.json():null};
  }finally{clearTimeout(timer)}
}
function viewBody(peer){
  const {subscriptionId,viewEpoch,serverMs,received}=device;
  return {subscriptionId,viewEpoch,tab:viewTab,seq:++viewSeq,at:serverMs+Math.floor(performance.now()-received),peer};
}
function dropView(suspend=false){
  ++viewCheck;
  if(!viewPeer||!device)return;
  viewPeer='';
  const body=viewBody('');
  if(suspend&&!full&&window.gateDropView){
    try{window.gateDropView(body,device.family)}catch{}
  }else devicePost('view',body,device.family,true).catch(()=>{});
}
function visiblePeer(){
  const peer=selectedPeer;
  return peer&&deviceAllowed()&&allowed(peer)&&peer!=='iapeer-system'&&hasHistory(peer)&&
    document.body.classList.contains('chatting')&&chatLog.dataset.peer===peer&&chatLog.clientHeight?peer:'';
}
async function syncPeerView(beat=false,recheck=true){
  const peer=visiblePeer(),info=device;
  if(viewPeer!==peer)dropView();
  if(!peer||!info||!viewTab||info.family!==receiptScope||(!beat&&viewPeer===peer))return;
  viewPeer=peer;
  const check=++viewCheck;
  const current=()=>check===viewCheck&&device===info&&peer===visiblePeer();
  try{
    const hash=await deviceHash();
    if(!current())return;
    if(hash!==info.endpointHash){dropView();refreshDevice(false);return}
    const r=await devicePost('view',viewBody(peer),info.family);
    if(!current())return;
    if(r.status===409&&recheck)refreshDevice(false);
  }catch{} // A lost heartbeat expires server-side; never keep a lease locally.
}
function paintPeerPush(note=''){
  const peer=peerPush.dataset.peer;
  if(!peerPush.open||peer!==selectedPeer)return;
  const on=peer!=='iapeer-system'&&deviceAllowed()&&device?.family===receiptScope;
  const pending=on&&pendingMutes.get(muteKey(device,peer));
  peerToggle.disabled=!on||deviceReading||!!pending;
  peerToggle.checked=pending?!pending.muted:!!on&&!device.muted.includes(peer);
  $('peerPushIcon').innerHTML=peerToggle.checked?ICON_BELL:ICON_BELL_OFF;
  $('peerPushStatus').textContent=note||(pending?'Сохраняем…':deviceReading?'Проверяем подписку…':
    on?peerToggle.checked?'Настройка для этого устройства. Пока чат виден, уведомления не приходят.':
      'Сообщения останутся в чате. Настройки других устройств не изменятся.':
    deviceStatus||'Включите уведомления на этом устройстве в настройках консоли.');
}
// An explicit off wins even when the browser failed to unsubscribe.
// This bit can suppress a hint, never enroll or grant preview permission.
const pushOffKey='web.push.explicit-off';
let explicitOff=false;
try{explicitOff=localStorage.getItem(pushOffKey)==='1'}catch{}
function rememberPushChoice(enabled){
  if(full)return;
  explicitOff=!enabled;
  try{
    if(enabled)localStorage.removeItem(pushOffKey);
    else localStorage.setItem(pushOffKey,'1');
  }catch{}
  ++deviceRead;
  deviceReading=false;
  $('pushReconnect').hidden=true;
}
function needsReconnect(sub,body,hash){
  return !full && !explicitOff && installedApp() && pushSupported && Notification.permission==='granted' &&
    (sub.expirationTime==null||sub.expirationTime>Date.now()) && body?.ready===true &&
    typeof body.key==='string' && !!body.key && (body.enabled===false ||
      (body.enabled===true && /^[a-f0-9]{64}$/.test(body.endpointHash) && body.endpointHash!==hash));
}
async function refreshDevice(recheck=true){
  if(!deviceAllowed())return paintPeerPush();
  const read=++deviceRead,family=receiptScope;
  const current=()=>read===deviceRead&&family===receiptScope&&deviceAllowed();
  deviceReading=true;deviceStatus='';paintPeerPush();
  let next, reconnect=false;
  try{
    const reg=await navigator.serviceWorker?.getRegistration?.('/');
    const sub=await reg?.pushManager.getSubscription();
    const hash=await endpointHash(sub);
    if(!hash||!current())return;
    const {status,body}=full?await devicePost('device',{endpointHash:hash},family):
      await fetchJson('/api/gate-push/key',{cache:'no-store',priority:'low',redirect:'error'});
    if(!current()||status===404)return;
    if(status===200)reconnect=needsReconnect(sub,body,hash);
    if(reconnect||status===200&&body?.enabled===false)return;
    if(status!==200||body?.enabled!==true||body.endpointHash!==hash||!isPushId(body.subscriptionId)||
      !isPushId(body.viewEpoch)||!Number.isSafeInteger(body.serverMs)||body.serverMs<=0||
      !Array.isArray(body.muted)||!body.muted.every(p=>typeof p==='string'))throw Error();
    const {viewEpoch,subscriptionId,muted,serverMs}=body;
    next={viewEpoch,subscriptionId,endpointHash:hash,muted,serverMs,received:performance.now(),family};
  }catch{if(current())deviceStatus='Не удалось проверить подписку. Попробуйте ещё раз.'}
  finally{
    if(current()){
      if(device&&(!next||next.subscriptionId!==device.subscriptionId||next.viewEpoch!==device.viewEpoch))dropView();
      device=next||null;
      $('pushReconnect').hidden=!reconnect;
      deviceReading=false;
      paintPeerPush();
      syncPeerView(true,recheck);
    }
  }
}
function pushChanged(){
  pushChannel?.postMessage('refresh');
  return refreshDevice();
}
try{
  pushChannel=new BroadcastChannel('web-peer-push');
  pushChannel.onmessage=e=>{if(e.data==='refresh')refreshDevice()};
}catch{}
$('chatPeer').onclick=e=>{
  const peer=selectedPeer;
  if(!e.isTrusted||!peer||!allowed(peer)||gateLocked()||document.hidden||peerPush.open)return;
  peerPush.dataset.peer=peer;
  $('peerPushTitle').textContent=peer;
  present(peerPush);
  if(peerPushCapable()&&peer!=='iapeer-system')refreshDevice();
  else paintPeerPush('Настройка уведомлений для этого чата недоступна.');
};
$('peerPushDone').onclick=()=>peerPush.close();
peerToggle.addEventListener('click',async e=>{
  const info=device,peer=peerPush.dataset.peer,muted=!peerToggle.checked;
  const current=()=>peerPush.open&&peer===selectedPeer&&peer===peerPush.dataset.peer&&
    info&&info.family===receiptScope&&deviceAllowed()&&allowed(peer);
  if(!e.isTrusted||peerToggle.disabled||!current()||peer==='iapeer-system')return paintPeerPush();
  const key=muteKey(info,peer);
  if(pendingMutes.has(key))return;
  pendingMutes.set(key,{muted});paintPeerPush();
  let note='';
  try{
    if(await deviceHash()!==info.endpointHash||device?.subscriptionId!==info.subscriptionId||!current())throw Error();
    const r=await devicePost('mute',{subscriptionId:info.subscriptionId,peer,muted},info.family);
    if(r.status!==200||r.body?.ok!==true)throw Error();
    await pushChanged();
  }catch{
    note='Изменение не подтверждено. Проверьте настройку ещё раз.';
    await refreshDevice();
  }finally{
    pendingMutes.delete(key);
    paintPeerPush(current()?note:'');
  }
});
function pauseView(suspend=false){
  dropView(suspend);
  if($('pushReconnect'))$('pushReconnect').hidden=true;
  ++deviceRead;deviceReading=false;device=null;
}
window.addEventListener('gate-suspend',()=>{viewPaused=true;pauseView(true)});
window.addEventListener('gate-resume',()=>{viewPaused=false;refreshDevice()});
window.addEventListener('pagehide',()=>{viewAway=true;pauseView()});
window.addEventListener('pageshow',()=>{if(viewAway){viewAway=false;refreshDevice()}});
window.addEventListener('online',()=>refreshDevice());
document.addEventListener('visibilitychange',()=>document.hidden?pauseView():refreshDevice());
new MutationObserver(()=>{if(peerPushCapable()&&viewPeer!==visiblePeer())syncPeerView()})
  .observe(chatLog,{childList:true,attributes:true,attributeFilter:['data-peer']});
setInterval(()=>{
  if(visiblePeer()&&!deviceReading&&!device&&deviceStatus)refreshDevice();
  else if(device)syncPeerView(true);
},4000);
function closePeerPush(){if(peerPush.open)peerPush.close()}
