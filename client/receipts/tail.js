import { reserveStill } from '../attachments/album.js';
import { keepPreviews, mediaThumb } from '../attachments/incoming.js';
import { draftThumbnail, photoSizeOf } from '../attachments/staging.js';
import { gateLocked } from '../connection/gate.js';
import { renderMessage } from '../dialog/messages.js';
import { ledgerOrder } from '../history/order.mjs';
import { hasHistory, sessionStartsFor } from '../history/pages.js';
import { cancelPress, followTail, jumpLatest, preserveReading, syncReading } from '../history/position.js';
import { ledgerMessages } from '../history/projection.js';
import { rememberPaintedRow, renderLog } from '../history/reconcile.js';
import { selectedPeer } from '../navigation/select.js';
import { pendingMarkup, pendingRow } from './pending.js';
import { pendingById } from './queue.js';
import { receiptScope } from './vault.js';
import { unpinDisclosure } from '../turns/disclosure.js';
import { peerTurns } from '../turns/state.js';
import { $, chatEl, chatLog, composerWrap } from '../ui/dom.js';
export { atLedgerEnd, attachLocalPhotos, groupRow, hasSentCovers, keepTiles, paintPending, rememberSentCovers, showOwnAttempt };

// The receipt queue is a suffix, never part of chronological turn ordering.
// An optimistic send or a transport verdict need not replace every message.
// The tail depends only on the next sibling. Avoid a reverse :has(+ …)
// dependency across hundreds of bubbles when the pending suffix changes.
function groupRow(row){
  const next=row.nextElementSibling;
  row.classList.toggle('grouped',!!next && !row.matches('.prose') && !next.matches('.prose') &&
    ['in','out'].some(dir=>row.classList.contains(dir)&&next.classList.contains(dir)));
}
function attachLocalPhotos(){
  for(const img of chatLog.querySelectorAll('.optimistic img.photo:not([src])')){
    const row=img.closest('.pending'),idx=Number(img.parentElement.dataset.index);
    const f=pendingById(row.dataset.chatId)?.originalFiles?.[idx];
    const blob=f&&draftThumbnail(f);
    if(!blob)continue;
    const url=URL.createObjectURL(blob);
    img.onload=img.onerror=()=>URL.revokeObjectURL(url);
    img.loading='eager';img.src=url;
  }
}
function showOwnAttempt(p){
  if(p.peer!==selectedPeer)return;
  unpinDisclosure();
  cancelPress();
  chatEl.style.setProperty('--comp-h',composerWrap.offsetHeight+'px');
  paintPending(false);
  if(!followTail||!hasHistory(p.peer))jumpLatest();
}
// Keep only small local pixels across a chat switch, never an original,
// URL or detached DOM. A cover cannot authorize a preview or download.
const sentCovers=new Map();
function hasSentCovers(){return sentCovers.size>0}
function rememberSentCovers(p,m){
  if(mediaThumb()&&keepPreviews()&&!gateLocked()){
    for(const [index,file] of (p.originalFiles||[]).entries()){
      const key=coverKey(m,index),blob=draftThumbnail(file);
      if(key&&blob)sentCovers.set(key,{blob,size:photoSizeOf(file)});
    }
    while(sentCovers.size>20)sentCovers.delete(sentCovers.keys().next().value);
  }
}
function coverKey(m,index){
  const token=m.photos?.[index]||m.files?.find(f=>f.index===index)?.token;
  return token&&JSON.stringify([receiptScope,m.peer,m.id,m.chatId,index,token]);
}
for(const event of ['gate-suspend','gate-forget-previews','pagehide','offline'])
  window.addEventListener(event,()=>{
    sentCovers.clear();
    for(const img of chatLog.querySelectorAll('.local-cover'))img.remove();
  });
function keepTiles(previous,row,m){
  if(!row||!previous&&!sentCovers.size)return;
  for(const img of row.querySelectorAll('.album img.photo')){
    const idx=img.parentElement.dataset.index;
    const key=coverKey(m,Number(idx));
    if(img.naturalWidth){sentCovers.delete(key);continue}
    if(img.parentElement.querySelector('.local-cover'))continue;
    let tile=previous?.querySelector('.album [data-index="'+idx+'"] img.photo');
    if(!tile?.src){
      const cover=sentCovers.get(key);
      if(!cover||!keepPreviews()||gateLocked())continue;
      if(cover.size)reserveStill(img,cover.size);
      tile=new Image();
      const url=URL.createObjectURL(cover.blob);
      tile.onload=tile.onerror=()=>URL.revokeObjectURL(url);
      tile.src=url;
    }
    tile.className='local-cover';tile.alt='';
    img.after(tile);
    img.addEventListener('load',()=>{
      if(img.isConnected)sentCovers.delete(key);
      tile.remove();
    },{once:true});
    if(!sentCovers.has(key))img.addEventListener('error',()=>tile.remove(),{once:true});
  }
}
function paintPending(keepScroll,confirmed) {
  const peer=selectedPeer, log=$('log');
  if(!peer || !hasHistory(peer) || !log.querySelector('.msg:not(.pending)')){
    renderLog(keepScroll);return;
  }
  syncReading();
  const previous=confirmed&&pendingRow(confirmed);
  for(const card of log.querySelectorAll(':scope > .pending'))card.remove();
  const confirmedHtml=confirmed?renderMessage(confirmed,false,null,peer):'';
  const html=confirmedHtml+pendingMarkup(peer);
  const start=log.lastElementChild;
  log.insertAdjacentHTML('beforeend',html);
  attachLocalPhotos();
  if(confirmed){
    rememberPaintedRow(start.nextElementSibling,confirmedHtml);
    keepTiles(previous,start.nextElementSibling,confirmed);
  }
  for(let row=start||log.firstElementChild;row;row=row.nextElementSibling)groupRow(row);
  preserveReading();
}
function atLedgerEnd(m){
  const peer=m.peer;
  const rows=ledgerMessages(peer);
  // The reference ordering decides ties and hidden history. A new session
  // divider, turn split or filtered row always uses the complete renderer.
  const starts=sessionStartsFor(peer);
  const newest=starts.reduce((a,b)=>Math.max(a,b),-Infinity);
  if(starts.length && !rows.some(x=>x!==m && Date.parse(x.ts)>=newest))return false;
  const last=ledgerOrder(rows,peerTurns(peer)).at(-1);
  return last?.kind==='msg' && last.ref===m.id;
}
