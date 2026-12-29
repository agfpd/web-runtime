import { meta } from '../connection/profile.js';
import { ledgerMessages } from '../history/projection.js';
import { peerTurns } from './state.js';
export { actionChevron, hasDeliveredReply, iapTitle, isOwnerIap, replacesReply, unresolvedAction };

const actionChevron='<span aria-hidden="true" class="chev"></span>';
function isOwnerIap(s){
  if(s.outbound)return !!s.label&&s.label.split(' · ')[0]===meta?.owner;
  return s.fromIntelligence==='natural'||!!s.from&&s.from===meta?.owner;
}
function iapTitle(s){
  const status=s.isError?'failed':s.outcome;
  const verb=({accepted:'Отправил',queued:'В очереди',pending:'Ждёт подтверждения',failed:'Ошибка отправки'})[status]||'Статус неизвестен';
  return 'IAP · '+(s.label||'пир')+' · '+verb;
}
function replyText(s){
  if(s.kind==='text'&&s.phase==='final_answer'&&!s.textTruncated)return s.text;
  if(s.outbound&&s.outcome==='accepted'&&s.label===meta?.owner+' · web'&&!s.inputTruncated)return s.input;
}
function replacesReply(m){
  if(m.dir!=='in'||m.kind==='system'||!m.text)return false;
  // Only invalidate candidate turns. No new requests for protected bodies.
  return peerTurns(m.peer).some(t=>t.steps.some(s=>
    replyText(s)===m.text&&deliveredCopy(t.key,m.text,s.at,s.outbound)));
}
function hasDeliveredReply(s,tkey){
  // Only a real chat message renders the delivered body/album. This
  // action still has its own receipt, position and on-demand details.
  return deliveredCopy(tkey,replyText(s),s.at,s.outbound);
}
function deliveredCopy(tkey,text,at,receipt){
  if(!text||!Number.isFinite(at)||/^\[restricted\]$/i.test(text))return false;
  const peer=tkey.split(':')[0];
  const turns=peerTurns(peer);
  const index=turns.findIndex(t=>t.key===tkey);
  if(index<0)return false;
  const t=turns[index],next=turns[index+1];
  const rows=ledgerMessages(peer);
  return rows.some(m=>{
    if(m.dir!=='in'||m.kind==='system'||m.text!==text||
       (t.runtime&&m.runtime&&t.runtime!==m.runtime))return false;
    const ms=Date.parse(m.ts);
    // A mid-turn follow-up can advance the durable anchor past an
    // earlier delivery. Require both rows in this turn, not an ID guess.
    if(m.id<=t.afterId){
      if(!receipt||m.id===t.afterId||ms<t.startedAt)return false;
      const anchor=rows.find(a=>a.id===t.afterId&&a.dir==='out');
      const end=Date.parse(anchor?.ts);
      if(!Number.isFinite(end)||end<ms||next&&end>=next.startedAt)return false;
    }
    return Math.abs(ms-at)<60000&&(!next||ms<next.startedAt);
  });
}
function unresolvedAction(s,status){
  return status==='error'||status==='pending'||s.isError||s.tool==='session.error'||
    s.tool==='interrupt'||s.outbound&&s.outcome!=='accepted';
}
