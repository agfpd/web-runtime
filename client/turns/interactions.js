import { feature } from '../connection/profile.js';
import { notePosition } from '../history/position.js';
import { selectedPeer } from '../navigation/select.js';
import { detailMode, disclose, readMode, usableDetail } from './details.js';
import { disclosureFor, dropBlockDetails, dropDetail } from './disclosure.js';
import { dropBlockIap, pinIapHeader, pinMessage } from './iap.js';
import { patchTurn } from './patch.js';
import { peerTurns, turnById } from './state.js';
import { $, chatLog } from '../ui/dom.js';
import { speakMessage } from '../voice/speech.js';

// Only this block loses its disclosures. Other positions in the same
// turn may carry independent selections and in-flight grants.
function closeIapBlock(t,block){
  dropBlockDetails(block);
  dropBlockIap(block);
  for(const button of block.querySelectorAll('.iap-toggle[aria-expanded=true]')){
    const index=button.parentElement.dataset.step;
    if(index===undefined)t.inboundOpen=false;
    else if(t.steps[index])t.steps[index].open=false;
  }
}
function toggleIap(button){
  const card=button.parentElement,block=button.closest('.turn');
  const t=turnById(selectedPeer,block.dataset.turn);
  const index=card.dataset.step;
  const item=index===undefined?t?.inbound:t?.steps[index];
  if(!item)return;
  const y=button.getBoundingClientRect().top;
  const open=button.getAttribute('aria-expanded')!=='true';
  if(index===undefined)t.inboundOpen=open;
  else item.open=open;
  if(open){
    t.pauseIap=false;
    t.expiredIap?.delete(item.messageId);
  }else{
    const detail=disclosureFor(item);
    if(detail)dropDetail(detail);
  }
  patchTurn(t);
  if(!button.isConnected)return;
  chatLog.scrollTop+=Math.round(button.getBoundingClientRect().top-y);
  notePosition();
  if(open)pinIapHeader(card,item.messageId,y);
}
// Preserve a reader's position unless the new rows would all be
// behind the composer. Reveal the beginning, not a long block's end.
function revealStart(header,top,opening){
  if(!header)return;
  const rect=header.getBoundingClientRect();
  if(opening){
    const bounds=chatLog.getBoundingClientRect();
    const low=Math.max(bounds.top,$('chatHeader').getBoundingClientRect().bottom)+4;
    const high=Math.min(bounds.bottom,$('composerWrap').getBoundingClientRect().top)-6;
    const space=Math.min(header.parentElement.getBoundingClientRect().height,rect.height*4);
    top=Math.min(top,Math.max(low,high-space));
  }
  chatLog.scrollTop+=Math.round(rect.top-top);
  notePosition();
}
// Клики в ленте — делегированием: раскрывашки ходов/шагов переживают перерисовку,
// потому что состояние open/collapsed живёт в модели хода, а не в DOM-узле.
$('log').addEventListener('click', e => {
  if (!e.target.closest) return;
  const iapToggle=e.target.closest('.iap-toggle');
  if(iapToggle){toggleIap(iapToggle);return}
  const read=e.target.closest('.iap-read');
  const header=e.target.closest('.outbound:has(.iap-read) .thdr:not(.iap-toggle)');
  if((read||header)&&usableDetail()){
    const block=e.target.closest('.turn');
    const slot=read?.closest('[data-iap-id]')||header?.parentElement.querySelector('[data-iap-id]');
    const t=block&&turnById(selectedPeer,block.dataset.turn);
    if(slot&&t){
      const id=slot.dataset.iapId,top=slot.getBoundingClientRect().top;
      t.pauseIap=false;t.expiredIap?.delete(id);
      patchTurn(t);
      pinMessage(id,top);
      return;
    }
  }
  if(read){if(!detailMode)readMode();else if(!detailMode.enabled)$('detailBtn').click();return}
  const toggle=e.target.closest('.group-toggle');
  if(toggle){
    const row=toggle.closest('.turn'),group=toggle.closest('.action-group');
    const t=turnById(selectedPeer,row.dataset.turn);
    if(!t)return;
    const y=toggle.getBoundingClientRect().top,key=group.dataset.group;
    t.groups ||= new Set();
    if(toggle.getAttribute('aria-expanded')==='true'){
      t.groups.delete(key);
      for(const card of group.querySelectorAll('.tcard')){
        const step=t.steps[Number(card.dataset.step)];
        if(!step)continue;
        step.open=false;
        const d=disclosureFor(step);
        if(d)dropDetail(d);
      }
    }else t.groups.add(key);
    t.pauseIap=false;
    patchTurn(t);
    const next=chatLog.querySelector('.turn[data-block="'+CSS.escape(row.dataset.block)+'"] [data-group="'+CSS.escape(key)+'"] > .group-toggle');
    revealStart(next,y,t.groups.has(key));
    return;
  }
  const btn = e.target.closest('.spk');
  if (feature('tts') && btn && e.isTrusted) { speakMessage(btn, Number(btn.dataset.mid)); return; }
  const more = e.target.closest('.inmore');
  if (more) {
    // Разворот тела конверта. Состояние — в модели хода, не в DOM: patchTurn
    // перерисовывает блок на каждом шаге — иначе разворот схлопывался бы.
    // Карточка с data-step — mid-turn конверт (своя свёртка шага); без — шапка.
    const card = more.closest('.inbound');
    if (card && card.dataset.step !== undefined) {
      const t = peerTurns(selectedPeer).find(x => x.key === card.dataset.turn);
      const s = t && t.steps[Number(card.dataset.step)];
      if (s) { s.open = !s.open; patchTurn(t); }
      return;
    }
    const block = more.closest('.turn');
    const t = block && peerTurns(selectedPeer).find(x => x.key === block.dataset.turn);
    if (t) { t.inboundOpen = !t.inboundOpen; patchTurn(t); }
    return;
  }
  const stepHdr=e.target.closest('.tcard > .thdr[role=button],.tcard > .iap-details');
  if(stepHdr){
    const card=stepHdr.parentElement,t=turnById(selectedPeer,card.dataset.turn);
    const s=t?.steps[Number(card.dataset.step)];
    if(!s)return;
    if(card.classList.contains('private')){
      if(!usableDetail())return;
      disclose(card,s,t);
    }else{
      const y=stepHdr.getBoundingClientRect().top;
      s.open=!s.open;
      patchTurn(t);
      chatLog.scrollTop+=Math.round(stepHdr.getBoundingClientRect().top-y);
      notePosition();
    }
    return;
  }
  const turnHead = e.target.closest('.turn > .thead');
  if (turnHead) {
    const block = turnHead.parentElement;
    const t = peerTurns(selectedPeer).find(x => x.key === block.dataset.turn);
    if (t) {
      const top=turnHead.getBoundingClientRect().top;
      const opened=t.openBlocks??=new Set();
      const ref=block.dataset.block;
      if(opened.has(ref)){closeIapBlock(t,block);opened.delete(ref)}
      else opened.add(ref);
      patchTurn(t);
      const next=chatLog.querySelector('.turn[data-block="'+CSS.escape(block.dataset.block)+'"] .thead');
      revealStart(next,top,opened.has(ref));
    }
  }
});
