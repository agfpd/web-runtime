import { makePicker } from '../attachments/picker.js';
import { hideMenu, loadCommands } from '../composer/commands.js';
import { updateSendState } from '../composer/send.js';
import { full, meta } from './profile.js';
import { refreshing } from './refresh.js';
import { loadLimits } from '../fleet/limits.js';
import { hasHistory, historyFailed, historyScope, isHistoryLoading, loadPeerHistory } from '../history/pages.js';
import { renderLog } from '../history/reconcile.js';
import { resumeRoute } from '../navigation/screens.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { $, phoneLayout } from '../ui/dom.js';
import { scheduleViewport } from '../ui/viewport.js';
export { cachedPeer, continuousTab, gateLocked, isolateSurface, localOnly, navigationLocked, parkImage, pausedTab, protectedView };

// Visibility is not an access signal. Only a paired gate enforcing the
// current session may opt into an uninterrupted hidden tab.
function continuousTab(){
  return window.gateReady===true && window.gateContinuity===true &&
    !full && !!receiptScope && receiptScope===meta?.sessionFamily &&
    (!window.gateVerifiedFamily||window.gateVerifiedFamily===receiptScope) &&
    !gateLocked() && navigator.onLine!==false;
}
function pausedTab(){return document.hidden&&!continuousTab()}
function gateLocked() {
  return localOnly()||protectedView();
}
// An installation-specific gate may keep only the currently rendered surface.
// This capability grants no network access. Local mode is never inferred by Web.
function localOnly(){return window.gateReady===true&&window.gateLocal===true}
function localSessions(){
  return localOnly()&&window.gateSessions===true&&receiptScope&&
    receiptScope===meta?.sessionFamily&&!document.hidden;
}
function navigationLocked(){
  return gateLocked()&&(!localSessions()||protectedView());
}
function cachedPeer(peer){
  return hasHistory(peer)===true && historyScope(peer)===receiptScope;
}
function localRoute(el){
  return el.id==='back'||(el.matches('#peers .peer')&&el.dataset.offline==='ready');
}
function protectedView(){
  return window.gateReady===true&&(document.body.inert||document.body.style.visibility==='hidden');
}
const frozenTargets='a,button,summary,select,input,video,audio,[role=button],[tabindex],.peer,.thead,.thdr';
// Do not retain detached image nodes on logout or session replacement.
const parkedImages=new WeakMap();
function parkImage(img,path){parkedImages.set(img,path)}
window.addEventListener('gate-suspend',()=>{
  // A wider viewport on return must not reveal a previously hidden directory.
  if(phoneLayout.matches&&document.body.classList.contains('chatting'))
    document.body.classList.add('local-chat-only');
});
function isolateSurface(){
  if(!localOnly())return;
  if(localSessions()){
    for(const row of $('peers').querySelectorAll('.peer')){
      const ready=cachedPeer(row.dataset.peer);
      row.dataset.offline=ready?'ready':'missing';
      if(!ready)row.setAttribute('aria-disabled','true');
    }
  }
  for(const el of document.querySelectorAll(frozenTargets)){
    if(localSessions()&&localRoute(el))continue;
    if(el.id==='input'||el.inert||el.contains($('input')))continue;
    el.inert=true;el.dataset.localInert='';
  }
  for(const img of document.querySelectorAll('img[loading=lazy][src]')){
    const path=img.getAttribute('src');
    if(img.complete||!path.startsWith('/api/'))continue;
    parkImage(img,path);
    img.removeAttribute('src');
  }
}
const isolation=new MutationObserver(isolateSurface);
function blockLocal(e){
  if(!localOnly())return;
  if(localSessions()&&(e.type==='click'||e.type==='keydown')){
    const route=e.target.closest?.('#back,#peers .peer');
    if(route&&localRoute(route))return;
  }
  const input=e.target===$('input');
  if(input&&!['drop','dragover','dragstart'].includes(e.type)&&
      !(e.type==='paste'&&e.clipboardData?.files.length))return;
  if(e.type==='keydown'&&['PageUp','PageDown','ArrowUp','ArrowDown','Home','End'].includes(e.key))return;
  e.preventDefault();e.stopImmediatePropagation();
}
for(const event of ['click','auxclick','dblclick','keydown','submit','drop','dragover','dragstart','paste','contextmenu'])
  window.addEventListener(event,blockLocal,true);
window.addEventListener('gate-local',()=>{
  if(!localOnly())return;
  document.body.classList.add('local-view');
  if(localSessions()){
    document.body.classList.remove('local-chat-only');
    document.body.classList.add('local-sessions');
    // Gate restores the body and scroll offsets just after gate-local.
    queueMicrotask(resumeRoute);
  }
  hideMenu();
  isolateSurface();
  isolation.observe(document.body,{subtree:true,childList:true});
  updateSendState();refreshing('local',true);
  scheduleViewport();
});
window.addEventListener('gate-resume',()=>{
  if(gateLocked())return;
  document.body.classList.remove('local-chat-only');
  resumeRoute();
  if(!document.body.classList.contains('local-view'))return;
  isolation.disconnect();
  const switched=document.body.classList.contains('local-sessions');
  document.body.classList.remove('local-view','local-sessions');
  for(const row of document.querySelectorAll('#peers [data-offline]')){
    delete row.dataset.offline;row.removeAttribute('aria-disabled');
  }
  for(const el of document.querySelectorAll('[data-local-inert]')){
    delete el.dataset.localInert;el.inert=false;
  }
  for(const img of document.querySelectorAll('img[loading=lazy]:not([src])')){
    const path=parkedImages.get(img);
    if(path){parkedImages.delete(img);img.src=path}
  }
  if(switched&&selectedPeer){
    const peer=selectedPeer;
    if(!$('fileInput'))makePicker();
    loadLimits();loadCommands(peer);
    if(!isHistoryLoading(peer)&&(!hasHistory(peer)||historyFailed(peer)))loadPeerHistory(peer);
    else if($('log').querySelector('img.photo:not([src])'))renderLog(true);
  }
  refreshing('local',false);updateSendState();
},true);
window.gateContinuitySupported=true;
window.gatePulseSupported=true;
window.gateLocalSupported=true;
window.gateSessionsSupported=true;
