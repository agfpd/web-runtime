// Only bootstrap reads may repeat. No stream, peer data or send until a
// fresh profile agrees with the session verified by the access overlay.
let bootJob=null, pendingResume=false;
function cold(){return document.getElementById('accessStatus')&&!document.body.dataset.access}
function bootResume(){
  if(!cold()||gateLocked())return;
  if(bootJob){pendingResume=true;return}
  if(!retries.has('profile'))void bootstrap()
}
window.addEventListener('gate-suspend',()=>{
  if(!cold())return;
  recovered('profile');
  pendingResume=false;
  bootJob?.abort();
});
window.addEventListener('gate-resume',bootResume);
async function bootstrap(){
  if(!cold()||bootJob||gateLocked())return;
  if(document.hidden)return retryRead('profile',bootstrap);
  const job=bootJob=new AbortController();
  const banner=$('accessStatus');
  const valid=()=>!job.signal.aborted&&cold()&&!gateLocked();
  refreshing('profile',true);
  banner.replaceChildren();
  let signIn=false,temporary=false;
  try{
    for(let round=0;round<2;round++){
      const ctl=new AbortController(), abort=()=>ctl.abort();
      const timer=setTimeout(()=>ctl.abort(new DOMException('Deadline','TimeoutError')),round?7500:4500);
      job.signal.addEventListener('abort',abort,{once:true});
      let res,body,interrupted=false;
      try{
        res=await fetch('/api/meta',{cache:'no-store',redirect:'error',signal:ctl.signal});
        if(res.status===200)body=await res.json();
      }catch(e){
        interrupted=true;
        window.gateHealth?.('access',transportFailure(e,ctl.signal),0);
      }finally{clearTimeout(timer);job.signal.removeEventListener('abort',abort)}
      if(!valid())return;
      temporary=interrupted||!res||res.status===408||res.status===429||res.status>=500;
      if(body){
        if(!await loadMeta(body,valid))break;
        scheduleViewport();
        loadSnapshot();
        if(full){
          loadVoiceHealth();loadApprovals();
          state.ntcDismissed=loadDismissed();loadNotices();
        }
        initPush();
        connectFleetEvents();connectActivitySummary();connectStream();loadRecent();
        return;
      }
      if(res&&res.status!==200){signIn=res.status===401||res.status===403;window.gateHealth?.('access',res.status,0)}
      if(round||res&&![408,502,503,504].includes(res.status))break;

      await new Promise(resolve=>setTimeout(resolve,250));
      if(!valid())return;
    }
  }catch{window.gateHealth?.('access','invalid',0)}
  finally{
    bootJob=null;
    if(cold()&&!gateLocked()&&(temporary||job.signal.aborted)){
      if(pendingResume&&job.signal.aborted)queueMicrotask(bootResume);
      else retryRead('profile',bootstrap);
    }else{
      recovered('profile');
      refreshing('profile',false);
      if(cold()&&!gateLocked()){
        const retry=document.createElement('button');
        retry.textContent='Try again';
        retry.onclick=()=>void bootstrap();
        banner.replaceChildren(signIn?'Sign in again. ':'Cannot open the console. ',retry);
      }
    }
    pendingResume=false;
  }
}
document.addEventListener('DOMContentLoaded',bootstrap,{once:true});
let backgroundAt = 0;
function resumeConsole() {
  if (gateLocked()) return;
  if (!receiptScope || document.hidden || !backgroundAt) return;
  const elapsed = Date.now() - backgroundAt;
  backgroundAt = 0;
  scheduleViewport();
  loadSnapshot();
  if (elapsed < 3000 && navigator.onLine) return;
  loadApprovals(); loadNotices();
  connectStream();
  connectFleetEvents(); connectActivitySummary();
  const peer = state.selected;
  if (peer) {
    checkPending();
    connectActivity(peer);
    if (state.historyLoadError[peer]) loadPeerHistory(peer);
  }
}
document.addEventListener('visibilitychange', () => {
  if(continuousTab()){backgroundAt=0;return}
  if (document.hidden) backgroundAt = Date.now(); else resumeConsole();
});
window.addEventListener('pageshow', e => { if (e.persisted) { backgroundAt = 1; resumeConsole(); } });
window.addEventListener('online', () => { backgroundAt = 1; resumeConsole(); });
setInterval(()=>{if(!document.hidden&&!gateLocked()&&Object.keys(state.activitySummary).length)scheduleSnapshotRefetch()},15000);
setInterval(loadSnapshot, 60_000); // slow safety poll behind the event-driven refetch
// Бэкстоп очереди: если SSE-плечо к демону моргнуло, аппрув не должен потеряться —
// он ждёт живого человека и сгорит по таймауту брокера через 300с.
setInterval(() => { if (!document.hidden) { loadApprovals(); loadNotices(); } }, 20_000);
// Keep a low-rate backstop even if a daemon misses a notification.
setInterval(()=>{if(document.hidden&&continuousTab()){loadApprovals();loadNotices();loadLimits()}},120_000);
