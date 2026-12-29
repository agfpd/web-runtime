import { continuousTab } from '../connection/gate.js';
import { allowed, meta } from '../connection/profile.js';
import { streamEpoch } from '../connection/streams.js';
import { fetchJson } from '../connection/transport.js';
import { renderMessage } from '../dialog/messages.js';
import { peerActivity } from '../fleet/activity.js';
import { unreadCount } from '../fleet/directory.js';
import { peerActivityKey } from '../fleet/order.mjs';
import { peerPreview } from '../fleet/previews.js';
import { fleetPeers, isHumanPeer, isSystemPeer } from '../fleet/snapshot.js';
import { ledgerOrder } from './order.mjs';
import { adoptHistory, hasHistory, historyFailed, isHistoryLoading, scopedMessages, scopedTurns } from './pages.js';
import { paintedMarkup, plainRow, rememberPaintedBlock, rememberPaintedRow } from './reconcile.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { restoreTurn } from '../turns/state.js';
import { rememberActivity } from '../turns/stream.js';
import { workBlocks } from '../turns/work-blocks.js';
import { renderTurnHtml } from '../turns/work-label.js';
import { $, chatLog } from '../ui/dom.js';
export { parkChat, pruneWarmPeers, resetWarming, scheduleWarm, takeWarm, visitChat };

// Speculation owns no receipt cursor, unread state or offline privileges.
// Nothing enters the regular chat ledger until an authorized selection.
const warmPages=new Map(), parked=new Map(), visits=new Map(), misses=new Map();
let warmJob=null,warmTimer=0,hoverPeer=null;
function warmAllowed(){
  return !document.hidden&&continuousTab()&&meta.messagePage===40&&meta.turnPage===12&&
    !navigator.connection?.saveData;
}
function chatPrepared(peer){
  const page=warmPages.get(peer);
  return reusableWarm(page,peer);
}
window.chatPrepared=chatPrepared;
function reusableWarm(job,peer){
  if(!job||job.peer!==peer||job.family!==receiptScope||!allowed(peer)||!warmAllowed())return false;
  const age=Date.now()-job.at;
  return age>=0&&age<300000;
}
function takeWarm(peer){
  // Transfer ownership synchronously, including any completed first half.
  // The background continuation may no longer issue a second GET or park DOM.
  const job=warmJob;
  if(!reusableWarm(job,peer)||job.controller.signal.aborted||isHistoryLoading(peer)||
    hasHistory(peer)||historyFailed(peer)||warmPages.has(peer))return;
  warmJob=null;
  rememberActivity(peer);
  return job;
}
function cancelWarm(){
  clearTimeout(warmTimer);warmTimer=0;
  warmJob?.controller.abort();
}
function resetWarming(){cancelWarm();hoverPeer=null}
function pruneWarmPeers(){
  if(warmJob&&!allowed(warmJob.peer))cancelWarm();
  for(const pool of [warmPages,parked])for(const key of pool.keys())if(!allowed(key))pool.delete(key);
}
function forgetWarm(){
  resetWarming();warmPages.clear();parked.clear();visits.clear();misses.clear();
}
for(const event of ['gate-suspend','gate-forget-previews','pagehide','offline'])
  window.addEventListener(event,forgetWarm);
document.addEventListener('visibilitychange',()=>document.hidden?cancelWarm():scheduleWarm());
function scheduleWarm(delay=350){
  if(!warmTimer&&!warmJob&&warmAllowed())warmTimer=setTimeout(pumpWarm,delay);
}
function rankWarm(){
  const now=Date.now();
  for(const pool of [warmPages,parked,visits,misses])
    for(const peer of pool.keys())if(!allowed(peer))pool.delete(peer);
  for(const [peer,page] of warmPages)if(now-page.at>=300000)warmPages.delete(peer);
  return fleetPeers().flatMap(p=>{
    const peer=p.personality;
    if(peer===selectedPeer||isHumanPeer(p)||isSystemPeer(p)||hasHistory(peer)||
       isHistoryLoading(peer)||historyFailed(peer)||misses.get(peer)>now)return [];
    const last=Math.max(peerActivityKey(p,peerActivity),Date.parse(peerPreview(peer)?.ts)||0);
    const score=peer===hoverPeer?4:unreadCount(peer)?3:visits.has(peer)?2:last>now-3600000?1:0;
    return score?[{peer,score,last}]:[];
  }).sort((a,b)=>b.score-a.score||b.last-a.last).slice(0,4);
}
$('peers').addEventListener('pointerover',e=>{
  const peer=e.target.closest('.peer')?.dataset.peer;
  if(!peer||e.pointerType!=='mouse'||peer===hoverPeer||peer===selectedPeer||!allowed(peer))return;
  hoverPeer=peer;
  clearTimeout(warmTimer);warmTimer=0;scheduleWarm(100);
});
async function buildPage(peer,messages,history,valid){
  if(!scopedMessages(peer,messages,40)||!scopedTurns(peer,history))return;
  const rows=messages.messages;
  const turns=history.turns.map(restoreTurn);
  const nodes=new Map(),byId=new Map(rows.map(m=>[m.id,m]));
  const fragment=document.createElement('template');
  let size=0,n=0;
  for(const item of workBlocks(ledgerOrder(rows,turns))){
    if(!valid())return;
    const m=item.kind==='msg'?byId.get(item.ref):null;
    if(m&&!plainRow(m))continue;
    if(m?.text?.length>65536)continue;
    const html=m?renderMessage(m,false,null,peer):renderTurnHtml(item);
    if((size+=html.length)>1000000)break;
    fragment.innerHTML=html;
    const node=fragment.content.firstElementChild;
    if(!node)continue;
    if(m)rememberPaintedRow(node,html,m);
    else rememberPaintedBlock(node,html);
    nodes.set(m?m.id:item.ref,node);
    // Yield to pending input instead of building a large page in one task.
    if(++n%6===0)await new Promise(done=>setTimeout(done,0));
  }
  return {peer,family:receiptScope,at:Date.now(),messages,turns,head:history.head,hasOlder:history.hasOlder,nodes};
}
async function pumpWarm(){
  warmTimer=0;
  if(!warmAllowed()||warmJob||isHistoryLoading(selectedPeer))return;
  const top=rankWarm(),peer=top.find(x=>!warmPages.has(x.peer))?.peer;
  if(!peer)return;
  const job=warmJob={peer,controller:new AbortController(),family:receiptScope,epoch:streamEpoch,at:Date.now()};
  const valid=()=>warmJob===job&&!job.controller.signal.aborted&&reusableWarm(job,peer)&&
    peer!==selectedPeer&&!hasHistory(peer)&&!isHistoryLoading(peer);
  const read=async(path,limit)=>{
    job[path]=fetchJson('/api/'+path+'?peer='+encodeURIComponent(peer)+'&scope=sessions&limit='+limit,
      {signal:job.controller.signal,cache:'no-store',priority:'low'});
    const result=await job[path];
    if(!valid()||result.status!==200||!result.body||JSON.stringify(result.body).length>750000)throw Error();
    return result.body;
  };
  try{
    // Read the boundary marker first. A rollover between the two
    // reads is then detected on subscription, not hidden by the cache.
    const history=await read('turns',12);
    const messages=await read('messages',40);
    const page=await buildPage(peer,messages,history,valid);
    if(!page)throw Error();
    if(valid()){
      for(const key of warmPages.keys())if(!top.some(x=>x.peer===key))warmPages.delete(key);
      page.epoch=job.epoch;warmPages.set(peer,page);
    }
  }catch{if(valid())misses.set(peer,Date.now()+60000)}
  finally{if(warmJob===job){warmJob=null;scheduleWarm()}}
}
function adoptPage(peer){
  if(!chatPrepared(peer)||hasHistory(peer)||isHistoryLoading(peer))return;
  const page=warmPages.get(peer);
  warmPages.delete(peer);
  adoptHistory(peer,page);
  return page.nodes;
}
function visitChat(peer){
  const reuse=adoptPage(peer)||parked.get(peer);
  parked.delete(peer);
  visits.set(peer,(visits.get(peer)||0)+1);
  return reuse;
}
function parkChat(){
  const peer=selectedPeer;
  if(!peer||!warmAllowed()||!allowed(peer)||!hasHistory(peer)||chatLog.dataset.peer!==peer)return;
  const nodes=new Map();
  let total=0;
  for(const node of chatLog.children){
    const html=paintedMarkup(node);
    if(!html||node.matches('.live,.pending,.turn:not(.collapsed)')||
      node.querySelector('img,video,audio,.att,.tcard.private.open,[data-iap-id]'))continue;
    if(nodes.size>=60||(total+=html.length)>1000000)break;
    node.classList.remove('fresh');
    nodes.set(node.dataset.block||Number(node.dataset.row),node);
  }
  parked.delete(peer);parked.set(peer,nodes);
  if(parked.size>3){
    const evict=[...parked.keys()].filter(key=>key!==peer).sort((a,b)=>(visits.get(a)||0)-(visits.get(b)||0))[0];
    parked.delete(evict);
  }
}
