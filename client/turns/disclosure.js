import { allowed } from '../connection/profile.js';
import { notePosition, preserveReading, syncReading } from '../history/position.js';
import { selectedPeer } from '../navigation/select.js';
import { usableDetail } from './details.js';
import { clearIap } from './iap.js';
import { turnById } from './state.js';
import { $, chatLog } from '../ui/dom.js';
export { DETAIL_IDLE, captureDisclosure, clearDisclosure, detailToggle, disclosureFor, dropBlockDetails, dropDetail, isDisclosurePinned, rearmDisclosures, registerDisclosure, retainDisclosure, touchDisclosure, transferDisclosures, unpinDisclosure };

// Bodies live only in these DOM nodes. One scroll pin, independent lifetimes.
const disclosures=new Map();
let disclosure=null;
function detailToggle(card){
  return card.querySelector('.iap-details')||card.querySelector('.thdr');
}
function dropDetail(d){
  if(disclosures.get(d.s)!==d)return;
  disclosures.delete(d.s);
  if(disclosure===d)disclosure=null;
  clearTimeout(d.timer);
  d.controller.abort();
  d.card.querySelector('.tbody').replaceChildren();
  d.card.classList.remove('open');
  detailToggle(d.card).setAttribute('aria-expanded','false');
}
function clearDisclosure(t,pause=true){
  clearIap(t,pause);
  if(!disclosures.size)return;
  syncReading();
  for(const d of disclosures.values())if(!t||d.t===t)dropDetail(d);
  preserveReading();
}
const DETAIL_IDLE=30*60*1000;

function transferDisclosures(prior,t){
  for(const d of [...disclosures.values()])if(d.t===prior){
    const step=t.steps.find(s=>s.detailId&&s.detailId===d.s.detailId&&s.tool===d.s.tool);
    if(!step||step.messageId!==d.s.messageId||d.s.outbound&&d.s.open&&!step.open){dropDetail(d);continue}
    disclosures.delete(d.s);
    d.t=t;d.s=step;
    disclosures.set(step,d);
  }
}

function armDetail(d){
  clearTimeout(d.timer);
  const remaining=Math.min(d.expires-Date.now(),d.mono-performance.now());
  if(remaining>0)d.timer=setTimeout(()=>armDetail(d),remaining);
  else {syncReading();dropDetail(d);preserveReading()}
}

function disclosureFor(step){return disclosures.get(step)}
function isDisclosurePinned(){return !!disclosure?.pin}
function unpinDisclosure(){if(disclosure)disclosure.pin=false}
function registerDisclosure(job,prior){
  disclosures.set(job.s,job);
  if(!prior||disclosure===prior)disclosure=job;
  armDetail(job);
}
function touchDisclosure(card){
  if(!card)return;
  for(const d of disclosures.values())if(d.card===card){
    if(Date.now()<d.expires&&performance.now()<d.mono){d.expires=Date.now()+DETAIL_IDLE;d.mono=performance.now()+DETAIL_IDLE}
    armDetail(d);break;
  }
}
function rearmDisclosures(){for(const d of disclosures.values())armDetail(d)}
function dropBlockDetails(block){
  for(const d of disclosures.values())if(block.contains(d.card))dropDetail(d);
}

function captureDisclosure(){
  for(const d of disclosures.values()){
    if(!d.card.isConnected)continue;
    const r=d.card.getBoundingClientRect();
    d.top=d.pin && r.bottom>$('chatHeader').getBoundingClientRect().bottom && r.top<$('composerWrap').getBoundingClientRect().top?r.top:null;
    d.scrolls=new Map([...d.card.querySelectorAll('pre.io')].map(n=>[n.dataset.field,n.scrollTop]));
  }
}
// Restore only the same invocation, in the same authorized DOM update.
function retainDisclosure(){
  let restored=false;
  for(const d of disclosures.values())restored=retainCard(d)||restored;
  return restored;
}
function retainCard(d){
  const {card,t,s}=d;
  if(Date.now()>=d.expires||!usableDetail()||t.peer!==selectedPeer||!allowed(t.peer)||turnById(t.peer,t.key)!==t){
    dropDetail(d);return false;
  }
  if(!card.isConnected){
    const index=t.steps.indexOf(s);
    const next=chatLog.querySelector('.tcard.private[data-turn="'+CSS.escape(t.key)+'"][data-step="'+index+'"]');
    if(!next||index<0){dropDetail(d);return false}
    // The step and detail grant were matched in transferDisclosures.
    // Take the current header and public copy from the new projection;
    // a new delivery may have removed a short preview or a signed slot.
    const body=next.querySelector('.tbody');
    const slot=next.querySelector('[data-iap-id]');
    if(!body||s.messageId&&slot&&slot.dataset.iapId!==s.messageId){dropDetail(d);return false}
    body.replaceWith(card.querySelector('.tbody'));
    card.className=next.className+' open';
    card.dataset.step=String(index);
    card.replaceChildren(...next.childNodes);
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
