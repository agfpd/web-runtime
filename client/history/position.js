import { isDocumentOpen } from '../attachments/reader.js';
import { inbox } from './inbox.mjs';
import { selectedPeer } from '../navigation/select.js';
import { captureDisclosure, isDisclosurePinned, retainDisclosure, unpinDisclosure } from '../turns/disclosure.js';
import { alignMessage, isIapPinned, unpinIap } from '../turns/iap.js';
import { $, chatLog } from '../ui/dom.js';
export { cancelPress, centerReply, firstAt, flowRows, followTail, followingAt, invalidateBlock, jumpLatest, notePosition, preserveReading, rememberReading, resetReading, restoreReading, syncReading };

// Pin the pressed message control, not just the top row. Never synthesize
// activation. Scrolling, cancellation or a peer change releases the pin.
let press=null;
function cancelPress(){if(press)press.cancel=true}
chatLog.addEventListener('pointerdown',e=>{
  press=null;
  if(!e.isPrimary || e.button!==0 || !e.target.closest('.msg[data-row],.iap-files[data-row]'))return;
  const target=e.target.closest('button,a')||e.target;
  press={target,peer:selectedPeer,id:e.pointerId,y:target.getBoundingClientRect().top,
    top:chatLog.scrollTop,x:e.clientX,py:e.clientY};
},true);
window.addEventListener('pointermove',e=>{
  if(press?.id===e.pointerId && Math.hypot(e.clientX-press.x,e.clientY-press.py)>8)press.cancel=true;
},true);
window.addEventListener('pointercancel',()=>{press=null},true);
window.addEventListener('pointerup',e=>{
  const down=press;
  if(down?.id===e.pointerId)setTimeout(()=>{if(press===down)press=null},400);
},true);
chatLog.addEventListener('click',e=>{
  const down=press;
  press=null;
  if(e.detail && down && (!down.target.contains(e.target) || down.cancel || down.peer!==selectedPeer ||
     !down.target.isConnected || Math.abs(chatLog.scrollTop-down.top)>1)){
    e.preventDefault();e.stopImmediatePropagation();
  }
},true);
chatLog.addEventListener('click',e=>{
  const bubble=e.target.closest('.compact-time');
  const toggle=e.target.closest('.sourceToggle');
  if(!bubble||!toggle)return;
  syncReading();
  toggle.setAttribute('aria-expanded',String(bubble.classList.toggle('details')));
  preserveReading();
});
chatLog.addEventListener('keydown',e=>{
  if(!e.target.matches('.thead,.thdr[role=button]')||!['Enter',' '].includes(e.key))return;
  e.preventDefault();
  const row=e.target.closest('.turn'),index=[...row.querySelectorAll('[role=button]')].indexOf(e.target);
  e.target.click();
  chatLog.querySelector('.turn[data-block="'+CSS.escape(row.dataset.block)+'"]')?.querySelectorAll('[role=button]')[index]?.focus({preventScroll:true});
});
let followTail = true;
let readingAnchor = null;
let lastTop=0;
const bookmarks=new Map();
function rememberReading(peer){
  syncReading();
  bookmarks.set(peer,{tail:followTail,anchor:readingAnchor||readPosition(),top:chatLog.scrollTop});
}
function resetReading(){
  readingAnchor=null;followTail=true;$('latest').hidden=true;
}
function restoreReading(peer){
  const saved=bookmarks.get(peer);
  if(!saved||saved.tail&&!inbox.count(peer))return;
  followTail=false;readingAnchor=saved.anchor;
  chatLog.scrollTop=saved.top;
  preserveReading();
}
function followingAt(y){return followTail&&Math.abs(y-lastTop)<=1}

// Split turns keep a stable, empty DOM block even when all their steps
// are folded. Its display:none rect is zero, not a sorted y coordinate.
// Re-index only structural changes, without any geometry reads. takeRecords
// covers a synchronous restore before the observer's microtask runs.
let flowIndex=null;
const stepIndex=new WeakMap();
function invalidateBlock(node,visibilityChanged){
  if(visibilityChanged)flowIndex=null;
  stepIndex.delete(node);
}
const flowChanges=new MutationObserver(()=>{flowIndex=null});
flowChanges.observe(chatLog,{childList:true});
function flowRows(){
  if(flowChanges.takeRecords().length)flowIndex=null;
  return flowIndex??=chatLog.querySelectorAll(':scope > :not(.turn:empty)');
}
function firstAt(rows,y){
  let lo=0, hi=rows.length;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(rows[mid].getBoundingClientRect().bottom<y)lo=mid+1;else hi=mid;
  }
  return lo;
}
function readPosition(){
  const rows=flowRows(), top=chatLog.getBoundingClientRect().top;
  const y=Math.max(top,$('chatHeader').getBoundingClientRect().bottom)+6;
  for(let i=firstAt(rows,y);i<rows.length;i++){
    const node=rows[i], d=node.dataset;
    const attr=['row','block','chatId'].find(k=>d[k]!=null);
    if(attr){
      if(attr==='block'){
        let steps=stepIndex.get(node);
        if(!steps){
          steps=node.querySelectorAll('.tlist > [data-step],.group-toggle[aria-expanded=true] + .group-body > [data-step]');
          stepIndex.set(node,steps);
        }
        const step=steps[firstAt(steps,y)];
        if(step)return {attr,id:d[attr],step:step.dataset.step,offset:step.getBoundingClientRect().top-top};
      }
      return {attr,id:d[attr],offset:node.getBoundingClientRect().top-top};
    }
  }
  return null;
}
function notePosition(){
  if(!chatLog.clientHeight || !selectedPeer)return;
  lastTop=chatLog.scrollTop;
  followTail=!isDocumentOpen()&&!isIapPinned() && !isDisclosurePinned() && chatLog.scrollHeight-chatLog.clientHeight-lastTop<=2;
  $('latest').hidden=followTail;
  readingAnchor=followTail?null:readPosition();
}
function syncReading(){
  captureDisclosure();
  // A scroll event can arrive after the next activity event.
  if(chatLog.scrollTop!==lastTop){unpinIap();notePosition()}
  return followTail;
}
function jumpLatest(){
  unpinIap();
  chatLog.scrollTop=chatLog.scrollHeight;
  lastTop=chatLog.scrollTop;
  resetReading();
}
$('latest').addEventListener('click',()=>{unpinDisclosure();jumpLatest()});
chatLog.addEventListener('scroll',()=>{
  if(Math.abs(chatLog.scrollTop-lastTop)>1)unpinIap();
  if(press && Math.abs(chatLog.scrollTop-press.top)>1)press.cancel=true;
  notePosition();
},{passive:true});
function preserveReading(){
  if(!chatLog.clientHeight || !selectedPeer)return;
  // Background delivery must not scroll the first missed reply off the
  // screen before the owner returns. Keep the current viewport instead.
  if(followTail&&document.hidden&&inbox.count(selectedPeer)){
    followTail=false;
    readingAnchor=readPosition();
  }
  if(retainDisclosure()||alignMessage())return;
  if(press && !press.cancel && press.peer===selectedPeer && press.target.isConnected){
    if(Math.abs(chatLog.scrollTop-press.top)<=1){
      chatLog.scrollTop+=Math.round(press.target.getBoundingClientRect().top-press.y);
      press.top=chatLog.scrollTop;
      notePosition();return;
    }
    press.cancel=true;
    notePosition();return;
  }
  if(followTail){jumpLatest();return}
  if(readingAnchor){
    const {attr,id,offset}=readingAnchor;
    const field=attr==='chatId'?'chat-id':attr;
    let node=chatLog.querySelector('[data-'+field+'="'+CSS.escape(id)+'"]');
    if(readingAnchor.step!=null){
      const step=chatLog.querySelector('[data-turn="'+CSS.escape(id.split('#')[0])+'"][data-step="'+CSS.escape(readingAnchor.step)+'"]');
      if(step?.getClientRects().length)node=step;
    }
    // WebKit truncates fractional assignments. Repeated restore/patch
    // cycles otherwise drift up a pixel on every negative fractional delta.
    if(node){
      const delta=node.getBoundingClientRect().top-chatLog.getBoundingClientRect().top-offset;
      // Round both directions symmetrically: Math.round(-0.5) is zero,
      // otherwise each narrow/wide round trip can add a pixel in WebKit.
      chatLog.scrollTop+=Math.sign(delta)*Math.round(Math.abs(delta));
    }
  }
  notePosition();
}

function centerReply(row,atStart=false){
  const box=chatLog.getBoundingClientRect(),r=row.getBoundingClientRect();
  const top=Math.max(box.top,$('chatHeader').getBoundingClientRect().bottom)+8;
  const bottom=Math.min(box.bottom,$('composerWrap').getBoundingClientRect().top)-8;
  unpinIap();
  unpinDisclosure();
  chatLog.scrollTop+=Math.round(r.top-top-(atStart?0:Math.max(0,(bottom-top-r.height)/2)));
  notePosition();
}
