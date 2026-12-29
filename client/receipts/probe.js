import { generation, selected } from '../composer/visit.js';
import { gateLocked } from '../connection/gate.js';
import { full, meta } from '../connection/profile.js';
import { fetchJson, readGeneration } from '../connection/transport.js';
import { appendLive } from '../history/append.js';
import { preserveReading, syncReading } from '../history/position.js';
import { selectedPeer } from '../navigation/select.js';
import { hasAttempt, pendingFor } from './queue.js';
import { matches, repaintAttempt, setVerdict } from './reconcile.js';
import { receiptScope } from './vault.js';
export { checkAttempt, checkPending, receiptGuard, sendWithProbe, uncertain };

function checkingStatus(p,active) {
  p.checking=active;
  if (p.peer!==selectedPeer) return;
  const button=document.querySelector('.pending[data-chat-id="'+p.chatId+'"] .check-send');
  if (button) {
    syncReading();
    button.parentElement.querySelector('.check-result').textContent=active?'Checking…':p.checkResult||'';
    button.disabled=active;
    button.textContent=active?'Checking…':'Check status';
    preserveReading();
  }
}
// A delayed read belongs to this admission and this visit to the chat.
// Reopening the same peer (or resuming the same family) starts a new one.
function receiptGuard(p,scope=receiptScope){
  const read=readGeneration, visit=generation;
  return ()=>!!scope&&scope===receiptScope&&read===readGeneration&&
    !gateLocked()&&!document.hidden&&navigator.onLine!==false&&
    (full||scope===meta?.sessionFamily&&(!window.gateVerifiedFamily||scope===window.gateVerifiedFamily))&&
    selected(p.peer,visit)&&hasAttempt(p)&&p.status!=='rejected';
}
const receiptReads=new WeakMap();
function checkAttempt(p,valid=receiptGuard(p)) {
  if(!valid())return;
  const prior=receiptReads.get(p);
  if(prior?.valid())return prior.done;
  const job={valid};
  receiptReads.set(p,job);
  checkingStatus(p,true);
  job.done=(async()=>{
    const result=await fetchJson('/api/send-status?peer='+encodeURIComponent(p.peer)+'&id='+p.chatId,{cache:'no-store'});
    if(!valid()||receiptReads.get(p)!==job)return;
    const reply=result.body;
    p.checkResult=result.status===200 && reply?.peer===p.peer && reply.chatId===p.chatId && reply.status==='unknown'
      ? 'Checked: no confirmation yet.' : 'Check failed. Delivery still unknown.';
    if(result.status!==200)return result.status===0||result.status===408||result.status===429||result.status>=500;
    if(!setVerdict(p,reply))return true;
    if(p.status==='rejected')return;
    // A status receipt carries no message text. Do not invent a history row.
    const page=await fetchJson('/api/messages?peer='+encodeURIComponent(p.peer)+'&scope=sessions',{cache:'no-store'});
    const m=page.status===200 && page.body?.messages?.find(x=>matches(x,p)&&x.id===reply.messageId);
    if(m&&valid()&&receiptReads.get(p)===job)appendLive(m);
  })().finally(()=>{
    if(receiptReads.get(p)!==job)return;
    receiptReads.delete(p);
    checkingStatus(p,false);
  });
  return job.done;
}
function checkPending() {
  for (const p of pendingFor(selectedPeer)) if (p.status!=='sending') checkAttempt(p);
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)checkPending()});
function uncertain(p,scope) {
  if (!hasAttempt(p) || p.status!=='sending') return;
  p.status='unknown';
  repaintAttempt(p);
  // A visit may have started while the POST was still sending. Use a
  // fresh read for this visit only, bound to the original family.
  const valid=receiptGuard(p,scope);
  const due=performance.now()+5000;
  // Join a pending early read. A slow first response must not consume
  // the second opportunity while the first request is still in flight.
  checkAttempt(p,valid)?.then(retry=>{
    if(!retry||!valid()||p.status!=='unknown')return;
    setTimeout(()=>{if(p.status==='unknown')checkAttempt(p,valid)},Math.max(500,due-performance.now()));
  });
}
async function sendWithProbe(p,path,opts,valid){
  // One read only, never before the actual send/commit. An unknown result
  // does not turn a still-pending POST into permission to resend.
  const timer=setTimeout(()=>{if(p.status==='sending')checkAttempt(p,valid)},2200);
  try{return await fetchJson(path,opts)}
  finally{clearTimeout(timer)}
}
