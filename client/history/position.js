// Pin the pressed message control, not just the top row. Never synthesize
// activation. Scrolling, cancellation or a peer change releases the pin.
let press=null;
chatLog.addEventListener('pointerdown',e=>{
  press=null;
  if(!e.isPrimary || e.button!==0 || !e.target.closest('.msg[data-row]'))return;
  const target=e.target.closest('button,a')||e.target;
  press={target,peer:state.selected,id:e.pointerId,y:target.getBoundingClientRect().top,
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
  if(e.detail && down && (!down.target.contains(e.target) || down.cancel || down.peer!==state.selected ||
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
let viewportFrame = 0;
let readingAnchor = null;
let lastTop=0;
// Split turns keep a stable, empty DOM block even when all their steps
// are folded. Its display:none rect is zero, not a sorted y coordinate.
// Re-index only structural changes, without any geometry reads. takeRecords
// covers a synchronous restore before the observer's microtask runs.
let flowIndex=null;
const stepIndex=new WeakMap();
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
  if(!chatLog.clientHeight || !state.selected)return;
  lastTop=chatLog.scrollTop;
  followTail=!reader&&!iapPin && !disclosure?.pin && chatLog.scrollHeight-chatLog.clientHeight-lastTop<=2;
  $('latest').hidden=followTail;
  readingAnchor=followTail?null:readPosition();
}
function syncReading(){
  for(const d of disclosures.values()){
    if(!d.card.isConnected)continue;
    const r=d.card.getBoundingClientRect();
    d.top=d.pin && r.bottom>$('chatHeader').getBoundingClientRect().bottom && r.top<$('composerWrap').getBoundingClientRect().top?r.top:null;
    d.scrolls=new Map([...d.card.querySelectorAll('pre.io')].map(n=>[n.dataset.field,n.scrollTop]));
  }
  // A scroll event can arrive after the next activity event.
  if(chatLog.scrollTop!==lastTop){iapPin=null;notePosition()}
  return followTail;
}
function jumpLatest(){
  iapPin=null;
  chatLog.scrollTop=chatLog.scrollHeight;
  lastTop=chatLog.scrollTop;
  followTail=true;readingAnchor=null;$('latest').hidden=true;
}
$('latest').addEventListener('click',()=>{if(disclosure)disclosure.pin=false;jumpLatest()});
chatLog.addEventListener('scroll',()=>{
  if(Math.abs(chatLog.scrollTop-lastTop)>1)iapPin=null;
  if(press && Math.abs(chatLog.scrollTop-press.top)>1)press.cancel=true;
  notePosition();
},{passive:true});
// Restore only the same invocation, in the same authorized DOM update.
function retainDisclosure(){
  let restored=false;
  for(const d of disclosures.values())restored=retainCard(d)||restored;
  return restored;
}
function retainCard(d){
  const {card,t,s}=d;
  if(Date.now()>=d.expires||!usableDetail()||t.peer!==state.selected||!allowed(t.peer)||turnById(t.peer,t.key)!==t){
    dropDetail(d);return false;
  }
  if(!card.isConnected){
    const index=t.steps.indexOf(s);
    const next=chatLog.querySelector('.tcard.private[data-turn="'+CSS.escape(t.key)+'"][data-step="'+index+'"]');
    if(!next||index<0){dropDetail(d);return false}
    if(s.messageId){
      const slot=next.querySelector('[data-iap-id]');
      if(slot?slot.dataset.iapId!==s.messageId:!hasDeliveredReply(s,t.key)){dropDetail(d);return false}
      card.querySelector('[data-iap-id]')?.remove();
      if(slot)card.querySelector('.iap-details,.tbody').before(slot);
    }
    card.className=next.className+' open';
    card.querySelector('.thdr').replaceWith(next.querySelector('.thdr'));
    detailToggle(card).setAttribute('aria-expanded','true');
    next.replaceWith(card);
  }
  for(const n of card.querySelectorAll('pre.io')){
    const y=d.scrolls?.get(n.dataset.field);
    if(y!==undefined)n.scrollTop=y;
  }
  d.scrolls=null;
  const top=d.top;d.top=null;
  if(top==null||!d.pin||!card.getClientRects().length)return false;
  chatLog.scrollTop+=Math.round(card.getBoundingClientRect().top-top);
  notePosition();
  return true;
}
function preserveReading(){
  if(!chatLog.clientHeight || !state.selected)return;
  if(retainDisclosure()||alignMessage())return;
  if(press && !press.cancel && press.peer===state.selected && press.target.isConnected){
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
