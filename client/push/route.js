// A locator cannot select a peer by itself. Only the current authenticated
// family can resolve it, once, against the live subscription and directory.
let pendingReply=null;
// A cold fragment and worker retries may arrive on either side of a
// completed resolve. ACK duplicates without superseding a newer choice.
const receivedReplies=new Set();
window.gatePendingReply=()=>pendingReply?.route||null;
function acceptReply(route){
  if(!isPushId(route))return false;
  receivedReplies.add(route);
  if(receivedReplies.size>8)receivedReplies.delete(receivedReplies.values().next().value);
  cancelEdge();
  replyJump?.abort();
  chatLog.querySelector('.push-target')?.classList.remove('push-target');
  if(pendingReply?.route!==route)pendingReply={route};
  queueMicrotask(openPendingReply);
  return true;
}
function replyReady(){
  return (full?state.meta?.pushDialog===1:window.gateReady===true&&state.meta?.gatePush===true&&
    receiptScope&&receiptScope===state.meta.sessionFamily&&
    (!window.gateVerifiedFamily||window.gateVerifiedFamily===receiptScope))&&
    !gateLocked()&&!document.hidden&&navigator.onLine!==false&&state.peers.length&&
    !goingBack&&!screens[level].dialog;
}
let replyJump=null;
function jumpToReply({peer,id,family}){
  replyJump?.abort();
  if(!Number.isSafeInteger(id)||id<=0||state.selected!==peer)return;
  const ctl=replyJump=new AbortController(),{signal}=ctl;
  const timer=setTimeout(()=>ctl.abort(),12000);
  const observer=new MutationObserver(find);
  const cancel=()=>ctl.abort();
  for(const event of ['pointerdown','wheel','keydown','pagehide','gate-suspend','popstate'])
    window.addEventListener(event,cancel,{capture:true,signal});
  signal.addEventListener('abort',()=>{observer.disconnect();clearTimeout(timer)},{once:true});
  const valid=()=>!signal.aborted&&replyReady()&&family===receiptScope&&allowed(peer)&&state.selected===peer;
  let checked=false;
  async function find(){
    if(!valid())return cancel();
    if(!state.historyLoaded[peer]||chatLog.dataset.peer!==peer)return;
    const row=chatLog.querySelector('.msg.in[data-row="'+id+'"]');
    if(!row){
      // Reconcile a warm or paged chat only within its existing scope.
      // Do not touch showAll, the older cursor or another session.
      if(checked)return;
      checked=true;
      const {status,body}=await fetchJson('/api/messages?peer='+encodeURIComponent(peer)+'&scope=sessions',
        {cache:'no-store',signal,redirect:'error'});
      if(!valid()||status!==200||!body||!scopedMessages(peer,body,1000)||
        (body.cutoff??null)!==(state.cutoff[peer]??null)||!body.messages.some(m=>m.id===id&&m.dir==='in'&&!m.kind))return;
      if(mergeMessages(body.messages))renderLog(true);
      return;
    }
    if(!state.messages.some(m=>m.id===id&&m.peer===peer&&m.dir==='in'&&!m.kind))return cancel();
    observer.disconnect();
    requestAnimationFrame(()=>{
      if(!valid()||!row.isConnected)return cancel();
      cancel();
      const box=chatLog.getBoundingClientRect(),r=row.getBoundingClientRect();
      const top=Math.max(box.top,$('chatHeader').getBoundingClientRect().bottom)+8;
      const bottom=Math.min(box.bottom,$('composerWrap').getBoundingClientRect().top)-8;
      iapPin=null;
      if(disclosure)disclosure.pin=false;
      chatLog.scrollTop+=Math.round(r.top-top-Math.max(0,(bottom-top-r.height)/2));
      notePosition();
      chatLog.querySelector('.push-target')?.classList.remove('push-target');
      row.classList.add('push-target');
      setTimeout(()=>row.classList.remove('push-target'),5000);
    });
  }
  observer.observe(chatLog,{childList:true});
  find();
}
async function openPendingReply(){
  const job=pendingReply;
  if(!job||job.busy||!replyReady())return;
  if(job.fragment){
    // Only traverse a verified extra fragment above this document's
    // directory or chat, never an unknown entry or while locked.
    const nav=window.navigation,entry=nav?.currentEntry;
    const prior=entry&&nav.entries()[entry.index-1];
    const slot=job.fragment;
    const adjacent=slot.key?entry?.key===slot.key&&prior?.sameDocument&&prior.key===screens[level].entryKey:
      !nav&&history.state==null&&slot.screen===screens[level]&&history.length===slot.screen.depth+1;
    delete job.fragment;
    if(adjacent&&(level===1||!level&&needsReplyFrame())){
      goingBack=true;
      history.back();
      return;
    }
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
  if(!level&&needsReplyFrame()&&!replyTrack?.atChat)return reserveReplyScreen(job);
  pendingReply=null;
  // A notification replaces the current chat; Back goes to the directory.
  if(state.selected!==job.peer){
    const replace=level===1&&!!screens[level].peer;
    if(replace)screens[level]={...screens[level],peer:job.peer};
    selectPeer(job.peer,replace);
  }
  jumpToReply(job);
}
function takeReplyFragment(event){
  if(location.hash.startsWith('#reply=')&&acceptReply(location.hash.slice(7))){
    const current=screens[level],nav=window.navigation;
    // A cold #reply is part of the initial document. A warm navigation
    // can instead have *already* pushed a same-document fragment.
    const prior=event&&nav?.entries()[nav.currentEntry?.index-1];
    const added=event?.isTrusted&&event.newURL===location.href&&event.oldURL===location.href.split('#')[0]&&history.state==null&&
      (current.entryKey?prior?.sameDocument&&prior.key===current.entryKey:history.length===current.depth+1);
    history.replaceState(history.state,'',location.pathname+location.search);
    // Without the Navigation API a warm push can add a duplicate over
    // the open reader. Pop just that verified entry, not the reader.
    if(added&&current.dialog===docViewer&&docViewer.open&&!navigationLocked()&&!goingBack){
      goingBack=true;
      history.back();
      return;
    }
    if(added&&!level&&!needsReplyFrame()){
      markScreen(false,true); // claim this slot, do not push a second one on resolve
    }else if(added&&(!level||level===1&&current.peer&&!current.dialog)){
      pendingReply.fragment={key:nav?.currentEntry?.key,screen:current};
    }else if(event&&history.state==null){
      markScreen(false);
    }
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
