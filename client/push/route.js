import { gateLocked } from '../connection/gate.js';
import { allowed, full, meta } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { fleetPeers } from '../fleet/snapshot.js';
import { cancelEdge } from '../navigation/edge.js';
import { cancelDirectoryChoice, canOpenReply, claimReplyFragment, enterReplyChat, needsReplyFrame, needsReplySlot, reserveReplyScreen, unwindReplyFragment } from '../navigation/screens.js';
import { cancelReplyJump, jumpToReply } from './jump.js';
import { deviceHash, isPushId } from './presence.js';
import { receiptScope } from '../receipts/vault.js';
import { chatLog } from '../ui/dom.js';
export { cancelPendingReply, openPendingReply, replyReady };

// A locator cannot select a peer by itself. Only the current authenticated
// family can resolve it, once, against the live subscription and directory.
let pendingReply=null;
function cancelPendingReply(){pendingReply=null}
// A cold fragment and worker retries may arrive on either side of a
// completed resolve. ACK duplicates without superseding a newer choice.
const receivedReplies=new Set();
window.gatePendingReply=()=>pendingReply?.route||null;
function acceptReply(route){
  if(!isPushId(route))return false;
  receivedReplies.add(route);
  if(receivedReplies.size>8)receivedReplies.delete(receivedReplies.values().next().value);
  cancelEdge();
  cancelDirectoryChoice();
  cancelReplyJump();
  chatLog.querySelector('.push-target')?.classList.remove('push-target');
  if(pendingReply?.route!==route)pendingReply={route};
  queueMicrotask(openPendingReply);
  return true;
}
function replyReady(){
  return (full?meta?.pushDialog===1:window.gateReady===true&&meta?.gatePush===true&&
    receiptScope&&receiptScope===meta.sessionFamily&&
    (!window.gateVerifiedFamily||window.gateVerifiedFamily===receiptScope))&&
    !gateLocked()&&!document.hidden&&navigator.onLine!==false&&fleetPeers().length&&
    canOpenReply();
}
async function openPendingReply(){
  const job=pendingReply;
  if(!job||job.busy||!replyReady())return;
  if(job.fragment){
    const slot=job.fragment;
    delete job.fragment;
    if(unwindReplyFragment(slot))return;
  }
  const family=receiptScope;
  if(!job.peer){
    job.busy=true;
    const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),12000);
    try{
      const endpointHash=full?await deviceHash():null;
      if(full&&!endpointHash){pendingReply=null;return}
      if(job!==pendingReply||family!==receiptScope||!replyReady())return;
      const res=await fetchJson(full?'/api/push/resolve':'/api/gate-push/resolve',{
        method:'POST',cache:'no-store',redirect:'error',signal:ctl.signal,
        headers:{'Content-Type':'application/json','X-Owner':'1',...full?{}:{'X-Session-Family':family}},
        body:JSON.stringify({route:job.route,...full?{endpointHash}:{}}),
      });
      if(job!==pendingReply)return;
      if(res.status!==200||typeof res.body?.peer!=='string'){
        if(res.status!==401&&res.status!==403)pendingReply=null;
        return;
      }
      job.peer=res.body.peer;
      job.id=res.body.id;
      job.family=family;
    }catch{if(job===pendingReply)pendingReply=null;return}
    finally{clearTimeout(timer);job.busy=false}
  }
  if(job!==pendingReply||!replyReady())return;
  if(job.family!==receiptScope||!allowed(job.peer)){pendingReply=null;return}
  if(needsReplySlot())return reserveReplyScreen(
    ()=>job===pendingReply&&replyReady()&&job.family===receiptScope&&allowed(job.peer),openPendingReply);
  pendingReply=null;
  enterReplyChat(job.peer);
  jumpToReply(job);
}
function takeReplyFragment(event){
  if(!location.hash.startsWith('#reply='))return;
  const route=location.hash.slice(7);
  if(receivedReplies.has(route))return claimReplyFragment(event,true);
  if(acceptReply(route)){
    const slot=claimReplyFragment(event);
    if(slot)pendingReply.fragment=slot;
  }
}
// In a running app a fragment launch may itself add a skippable
// entry. Claim only new, same-page reply links before they commit;
// never cancel Back, Forward or a navigation away from this document.
window.navigation?.addEventListener('navigate',event=>{
  if(!event.isTrusted||!event.cancelable||event.defaultPrevented||!event.hashChange||
     event.navigationType!=='push'||!needsReplyFrame())return;
  const url=new URL(event.destination.url);
  if(url.href.split('#')[0]!==location.href.split('#')[0]||!url.hash.startsWith('#reply='))return;
  const route=url.hash.slice(7);
  if(!isPushId(route))return;
  event.preventDefault();
  if(!receivedReplies.has(route))acceptReply(route);
});
takeReplyFragment();
window.addEventListener('hashchange',takeReplyFragment);
navigator.serviceWorker?.addEventListener?.('message',e=>{
  if(e.origin!==location.origin||e.source?.scriptURL!==new URL(full?'/sw.js':'/gate-sw.js',location.origin).href||
     e.data?.type!==(full?'web-reply':'gate-reply'))return;
  if(!receivedReplies.has(e.data.route)&&!acceptReply(e.data.route))return;
  e.ports[0]?.postMessage({ok:true});
});
for(const type of ['gate-resume','focus','pageshow','online','popstate'])
  window.addEventListener(type,openPendingReply);
document.addEventListener('visibilitychange',openPendingReply);
