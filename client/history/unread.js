import { gateLocked } from '../connection/gate.js';
import { allowed, full } from '../connection/profile.js';
import { recoverChat, recoveryFailed } from '../connection/streams.js';
import { renderPeers } from '../fleet/directory.js';
import { inbox, unreadLabel } from './inbox.mjs';
import { hasHistory, historyFailed, isHistoryLoading, loadOlder, loadPeerHistory, olderError } from './pages.js';
import { centerReply, firstAt, flowRows } from './position.js';
import { selectedPeer } from '../navigation/select.js';
import { locatingReply } from '../push/jump.js';
import { receiptScope } from '../receipts/vault.js';
import { $, chatLog, composerWrap, installedApp } from '../ui/dom.js';
export { openInbox, scheduleRead };

// Rehydrate via the authenticated stream, never from stored messages.
// Persist just numeric replay coordinates on an installed, paired device.
let inboxKey, inboxDirty=false, badgesDirty=false;
function openInbox(){
  let saved;
  if(!full&&installedApp()){
    inboxKey='web.read.v1.'+receiptScope;
    try{saved=JSON.parse(localStorage.getItem(inboxKey))}catch{}
  }
  inbox.open(saved,badges=>{
    if(badges)badgesDirty=true;
    if(inboxDirty)return;
    inboxDirty=true;
    queueMicrotask(()=>{
      inboxDirty=false;
      if(gateLocked()||!$('firstUnread'))return;
      if(inboxKey)try{localStorage.setItem(inboxKey,JSON.stringify(inbox.checkpoint()))}catch{}
      if(badgesDirty){
        badgesDirty=false;
        renderPeers();
        scheduleRead();
      }
    });
  });
}
function canRead(peer){
  return peer && !document.hidden && !gateLocked() && allowed(peer) &&
    chatLog.dataset.peer===peer && chatLog.clientHeight && document.body.classList.contains('chatting') &&
    !document.querySelector('dialog[open]') && !document.documentElement.classList.contains('pageZoom');
}
function readableHistory(peer){
  return hasHistory(peer)&&!isHistoryLoading(peer)&&!historyFailed(peer)&&!recoveryFailed(peer)&&!locatingReply(peer);
}
let readFrame=0;
function scheduleRead(){
  if(!readFrame&&!document.hidden)readFrame=requestAnimationFrame(inspectPage);
}
function inspectPage(){
  readFrame=0;
  const button=$('firstUnread'), peer=selectedPeer;
  if(!button)return;
  if(!peer||!inbox.count(peer)){button.hidden=true;return}
  if(!canRead(peer))return;
  const box=chatLog.getBoundingClientRect();
  const top=Math.max(box.top,$('chatHeader').getBoundingClientRect().bottom);
  const bottom=Math.min(box.bottom,composerWrap.getBoundingClientRect().top);
  if(readableHistory(peer)&&bottom>top){
    const rows=flowRows();
    for(let i=firstAt(rows,top);i<rows.length;i++){
      const row=rows[i],r=row.getBoundingClientRect();
      if(r.top>=bottom)break;
      const id=Number(row.dataset.row);
      if(!inbox.has(peer,id)||!row.matches('.msg.in')||!r.height)continue;
      // Seeing just a footer (e.g. after a jump to latest) is not reading
      // a tall reply. Require its start and at least one line in view.
      if(r.top>=top-1&&bottom-r.top>=Math.min(32,r.height)-1)inbox.shown(peer,id);
    }
  }
  const n=inbox.count(peer);
  button.hidden=!n;
  if(!n)return;
  const row=chatLog.querySelector('.msg.in[data-row="'+inbox.first(peer)+'"]');
  const label=unreadLabel(n,row&&row.getBoundingClientRect().top<top-1);
  if(button.textContent!==label)button.textContent=label;
}
async function showFirstUnread(){
  const peer=selectedPeer,id=inbox.first(peer);
  if(!id||!canRead(peer))return;
  const job=new AbortController();
  const current=()=>!job.signal.aborted&&peer===selectedPeer&&canRead(peer)&&inbox.has(peer,id);
  const find=()=>chatLog.querySelector('.msg.in[data-row="'+id+'"]');
  try{
    // Don't apply an asynchronous jump over newer input or navigation.
    for(const event of ['pointerdown','wheel','keydown','pagehide','gate-suspend','popstate'])
      window.addEventListener(event,()=>job.abort(),{capture:true,signal:job.signal});
    if(historyFailed(peer)||!hasHistory(peer))await loadPeerHistory(peer);
    if(!current())return;
    if(recoveryFailed(peer))await recoverChat(peer);
    if(!current()||!readableHistory(peer))return;
    // Only an explicit press can open previous sessions, never a push
    // or a speculative fetch. Keep the pointer on error for retry.
    if(!find()&&olderError(peer)!=='denied'){
      await loadOlder();
      if(olderError(peer))return;
    }
    if(!current()||!readableHistory(peer))return;
    const row=find();
    if(!row)return;
    centerReply(row,true);
    chatLog.querySelector('.unread-target')?.classList.remove('unread-target');
    row.classList.add('unread-target');
    setTimeout(()=>row.classList.remove('unread-target'),3000);
  }finally{job.abort();scheduleRead()}
}
$('firstUnread').addEventListener('click',showFirstUnread);
$('jumps').addEventListener('mousedown',e=>e.preventDefault());
chatLog.addEventListener('scroll',scheduleRead,{passive:true});
const readChanges=new MutationObserver(scheduleRead);
readChanges.observe(chatLog,{attributes:true,attributeFilter:['data-peer'],childList:true,subtree:true});
for(const dialog of document.querySelectorAll('dialog'))dialog.addEventListener('close',scheduleRead);
for(const type of ['gate-resume','pageshow','focus'])window.addEventListener(type,scheduleRead);
document.addEventListener('visibilitychange',()=>{
  if(readFrame)cancelAnimationFrame(readFrame);
  readFrame=0;
  scheduleRead();
});
