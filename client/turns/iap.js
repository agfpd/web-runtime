import { allowed } from '../connection/profile.js';
import { followingAt, jumpLatest, notePosition } from '../history/position.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { applyMode, detailMode, detailRequest, usableDetail } from './details.js';
import { DETAIL_IDLE, dropBlockDetails } from './disclosure.js';
import { turnById } from './state.js';
import { $, chatLog } from '../ui/dom.js';
export { alignMessage, clearIap, dropBlockIap, hasIapBody, iapSlot, isIapPinned, ownsIapSlot, pinIapHeader, pinMessage, rearmIap, reconcileIap, touchIap, unpinIap };

// The unfiltered IAP text is owned only by a disposable DOM node. No
// assignment to a turn, the chat ledger, the preview cache or a storage API.
const iapBodies=new Map();
const iapQueue=[];
let iapRunning=0,iapScheduled=false,iapPin=null;
function hasIapBody(id){return iapBodies.has(id)}
function ownsIapSlot(node){return iapBodies.get(node.dataset.iapId)?.slot===node}
function isIapPinned(){return !!iapPin}
function unpinIap(){iapPin=null}
function pinIapHeader(card,id,y){
  const slot=iapBodies.get(id)?.slot;
  if(slot&&card.contains(slot))iapPin={id,y,header:true};
}
function touchIap(id){
  const msg=iapBodies.get(id);
  if(!msg)return;
  if(Date.now()<msg.expires&&performance.now()<msg.mono){msg.expires=Date.now()+DETAIL_IDLE;msg.mono=performance.now()+DETAIL_IDLE}
  armIap(msg);
}
function rearmIap(){for(const d of iapBodies.values())armIap(d)}
function dropBlockIap(block){
  for(const d of iapBodies.values())if(block.contains(d.slot))dropIap(d);
}
function pinMessage(id,top){
  const d=iapBodies.get(id);
  if(!d)return;
  const low=Math.max(chatLog.getBoundingClientRect().top,$('chatHeader').getBoundingClientRect().bottom)+4;
  const high=Math.min(chatLog.getBoundingClientRect().bottom,$('composerWrap').getBoundingClientRect().top)-120;
  iapPin={id,y:Math.max(low,Math.min(top,high))};
  alignMessage();
}
function alignMessage(){
  const slot=iapBodies.get(iapPin?.id)?.slot;
  const node=iapPin?.header?slot?.parentElement?.querySelector('.iap-toggle'):slot;
  if(!node?.isConnected)return false;
  chatLog.scrollTop+=Math.round(node.getBoundingClientRect().top-iapPin.y);
  notePosition();return true;
}
function iapSlot(s,preview){
  const id=s.messageId;
  if(!/^[0-9a-f]{32}$/.test(id))return preview;
  const restricted=!preview||/^\[restricted\]$/i.test(s.outbound?s.input:s.body);
  return '<div class="iap-slot" data-iap-id="'+id+'">'+
    (restricted?'<button type="button" class="iap-read">Открыть и прочитать</button>':preview)+'</div>';
}
function iapActive(d){
  return iapBodies.get(d.id)===d&&d.slot.isConnected&&d.slot.matches(iapSlots)&&
    d.scope===receiptScope&&usableDetail()&&d.revision===detailMode.revision&&
    d.t.peer===selectedPeer&&allowed(d.t.peer)&&turnById(d.t.peer,d.t.key)===d.t;
}
function dropIap(d,expired=false){
  if(iapBodies.get(d.id)!==d)return;
  iapBodies.delete(d.id);
  if(iapPin?.id===d.id)iapPin=null;
  clearTimeout(d.timer);
  d.controller.abort();
  d.node.replaceChildren();
  d.slot.replaceChildren(...d.preview);
  if(expired){
    (d.t.expiredIap??=new Set()).add(d.id);
    const btn=document.createElement('button');
    btn.type='button';btn.className='iap-read';btn.textContent=d.caption?'Показать подпись':'Срок истёк · прочитать снова';
    d.slot.replaceChildren(btn);
    const card=d.slot.closest('.tcard');
    if(card)dropBlockDetails(card);
  }
}
function clearIap(t,pause=true){
  for(const d of iapBodies.values())if(!t||d.t===t){
    if(!t&&pause)d.t.pauseIap=true;
    if(!d.caption&&d.slot.parentElement?.querySelector('.iap-toggle'))(d.t.expiredIap??=new Set()).add(d.id);
    dropIap(d);
  }
  for(let i=iapQueue.length-1;i>=0;i--)if(iapQueue[i].controller.signal.aborted)iapQueue.splice(i,1);
}
function armIap(d){
  clearTimeout(d.timer);
  const left=Math.min(d.expires-Date.now(),d.mono-performance.now());
  if(left>0)d.timer=setTimeout(()=>armIap(d),left);
  else if(d.slot.isConnected)keepIapPosition(d.slot,()=>dropIap(d,true));
  else dropIap(d,true);
}
function keepIapPosition(slot,change){
  const caption=slot.dataset.caption;
  if(caption)slot=slot.closest('.thdr');
  const before=slot.getBoundingClientRect();
  const top=Math.max(chatLog.getBoundingClientRect().top,$('chatHeader').getBoundingClientRect().bottom);
  // A clipped sliver above the first readable row must not become the
  // anchor when a delayed multi-line caption expands it.
  const above=before.bottom<=top+(caption?Math.min(20,before.height/2):0);
  const y=chatLog.scrollTop,tail=followingAt(y);
  change();
  if(alignMessage())return;
  if(tail)jumpLatest();
  else if(above)chatLog.scrollTop=y+Math.round(slot.getBoundingClientRect().height-before.height);
  notePosition();
}
async function fetchIap(d){
  const {id,revision,t}=d;
  const q={peer:t.peer,turnId:t.key,detailId:id,revision};
  const result=await detailRequest('/api/tool-detail',q,d.controller,d);
  if(!iapActive(d))return;
  if(Date.now()>=d.expires||performance.now()>=d.mono){armIap(d);return}
  if([401,403,409].includes(d.status)){applyMode(null);return}
  if(d.caption){
    const ok=result?.tool===d.caption&&Object.keys(q).every(k=>result[k]===q[k])&&
      !result.unavailable&&!result.inputTruncated&&result.output===undefined&&typeof result.input==='string';
    keepIapPosition(d.slot,()=>{
      d.node.textContent=ok?result.input:'';
      d.node.classList.toggle('verified-title',!!(ok&&result.input.trim()));
    });
    return;
  }
  const valid=result?.tool==='IAP'&&Object.keys(q).every(k=>result[k]===q[k])&&result.output===undefined;
  const complete=valid&&typeof result.input==='string'&&!result.unavailable&&!result.inputTruncated;
  const why=valid?({missing:'Исходное сообщение не записано.',incomplete:'Сообщение записано не полностью.',
    ambiguous:'Нет однозначного совпадения.',restricted:'Нет доступа к сообщению.',limit:'Достигнут лимит поиска сообщений.'})[result.unavailable]:null;
  keepIapPosition(d.slot,()=>{
    d.node.className=complete?'iap-full inbody open':'intrunc';
    d.node.textContent=complete?result.input:why||(d.status===404?'Сообщение недоступно. Обновите историю.':'Сообщение недоступно. Сверните и снова раскройте ход.');
  });
}
// Queue order is DOM order, not arrival order. At each free channel
// sample the current viewport (including after a jump), so visible rows
// wait for at most the in-flight pair, never the entire preceding turn.
function pumpIap(){
  iapScheduled=false;
  while(iapRunning<2&&iapQueue.length){
    if(!usableDetail()){clearIap();return}
    const bounds=chatLog.getBoundingClientRect();
    const top=Math.max(bounds.top,$('chatHeader').getBoundingClientRect().bottom);
    const bottom=Math.min(bounds.bottom,$('composerWrap').getBoundingClientRect().top);
    let lo=0,hi=iapQueue.length;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(iapQueue[mid].slot.getBoundingClientRect().bottom<=top)lo=mid+1;
      else hi=mid;
    }
    if(lo===iapQueue.length)lo--;
    else if(lo>0){
      const gap=iapQueue[lo].slot.getBoundingClientRect().top-bottom;
      if(gap>0&&top-iapQueue[lo-1].slot.getBoundingClientRect().bottom<gap)lo--;
    }
    const pinned=iapPin&&iapBodies.get(iapPin.id);
    if(pinned?.pending)lo=iapQueue.indexOf(pinned);
    const [d]=iapQueue.splice(lo,1);
    if(!iapActive(d))continue;
    d.pending=false;
    iapRunning++;
    fetchIap(d).finally(()=>{iapRunning--;pumpIap()});
  }
}
const iapSlots='.turn:not(.collapsed) [data-iap-id]';
function reconcileIap(){
  if(!usableDetail()||!allowed(selectedPeer)){clearIap();return}
  iapQueue.length=0;
  const keep=new Set();
  for(const slot of chatLog.querySelectorAll(iapSlots)){
    if(slot.closest('.group-body')?.previousElementSibling?.getAttribute('aria-expanded')==='false')continue;
    const id=slot.dataset.iapId,block=slot.closest('.turn');
    const t=turnById(selectedPeer,block.dataset.turn);
    if(!t||keep.has(id))continue;
    if(t.pauseIap||t.expiredIap?.has(id)){
      if(!slot.querySelector('.iap-read')){
        const btn=document.createElement('button');
        btn.type='button';btn.className='iap-read';btn.textContent=slot.dataset.caption?'Показать подпись':'Прочитать сообщение';
        slot.replaceChildren(btn);
      }
      continue;
    }
    keep.add(id);
    let d=iapBodies.get(id);
    if(d&&d.t!==t){
      if(d.t.key===t.key&&d.t.peer===t.peer&&d.scope===receiptScope)d.t=t;
      else {dropIap(d);d=null}
    }
    if(!d){
      const caption=slot.dataset.caption;
      const node=document.createElement(caption?'span':'div');
      if(!caption){node.className='intrunc';node.textContent='Загружаю сообщение…'}
      d={id,t,node,caption,scope:receiptScope,revision:detailMode.revision,controller:new AbortController(),
        expires:Date.now()+DETAIL_IDLE,mono:performance.now()+DETAIL_IDLE};
      iapBodies.set(id,d);armIap(d);d.pending=true;
    }
    if(d.pending)iapQueue.push(d);
    if(d.slot!==slot){
      d.slot=slot;d.preview=Array.from(slot.childNodes);
      slot.replaceChildren(d.node);
    }
  }
  for(const d of iapBodies.values())if(!keep.has(d.id))dropIap(d);
  if(iapQueue.length&&!iapScheduled&&iapRunning<2){iapScheduled=true;queueMicrotask(pumpIap)}
}
