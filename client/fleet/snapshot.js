// ── fleet panel ──────────────────────────────────────────────────────────────
let snapshotJob=null, fleetRefetch=null, snapshotLoaded=false;
function snapshotAllowed(scope){
  return scope&&scope===receiptScope&&!gateLocked()&&(full||
    scope===state.meta?.sessionFamily&&(!window.gateVerifiedFamily||window.gateVerifiedFamily===scope));
}
function clearSnapshotTimer(){
  clearTimeout(fleetRefetch);
  fleetRefetch=null;
}
// One delayed signal for bootstrap, the selected chat and interrupted streams.
// The access overlay owns the locked page; no chat data is needed for a hint.
const waiting=new Set(),fleetWaiting=new Set();
function syncFleetIndicator(){
  for(const k of ['fleet','dotFleet']){
    if(fleetWaiting.has(k)&&!(state.selected&&state.historyLoaded[state.selected]))waiting.add(k);
    else waiting.delete(k);
  }
}
let refreshDelay=0;
function refreshing(key,on){
  const group=key==='fleet'||key==='dotFleet'?fleetWaiting:waiting;
  if(on)group.add(key);else group.delete(key);
  syncFleetIndicator();
  const indicator=$('refreshSpinner');
  if(!indicator)return;
  if(!waiting.size){
    clearTimeout(refreshDelay);refreshDelay=0;
    indicator.hidden=true;
  }else if(!refreshDelay&&indicator.hidden){
    refreshDelay=setTimeout(()=>{
      refreshDelay=0;
      if(waiting.size)indicator.hidden=false;
      trackRefresh();
    },350);
  }
  trackRefresh();
}
// One pending timer per read channel. Only failed GETs and closed
// EventSources participate; never replay sends or compete with CONNECTING.
const retries=new Map();
function recovered(key){
  clearTimeout(retries.get(key)?.timer);
  retries.delete(key);
}
function retryRead(key,read){
  const slot=retries.get(key)||{delay:1500};
  slot.read=read;
  if(slot.timer)return;
  retries.set(key,slot);
  slot.timer=setTimeout(()=>{
    slot.timer=null;
    if(!pausedTab()&&!gateLocked())slot.read();
    else retryRead(key,slot.read);
  },slot.delay);
  slot.delay=Math.min(15000,slot.delay*2);
}
function watchSource(key,es,current,reopen){
  es.addEventListener('open',()=>{if(current())recovered(key)});
  es.addEventListener('error',()=>{
    if(current()&&es.readyState===EventSource.CLOSED)
      retryRead(key,()=>{if(current())reopen()});
  });
}
async function loadSnapshot() {
  const scope=receiptScope;
  if(!snapshotAllowed(scope)||pausedTab())return;
  clearSnapshotTimer();
  if(snapshotJob){
    // An invalidation is not a reason to discard a usable response.
    // All callers during this GET share one follow-up, not the whole stream.
    const pending=snapshotJob;
    pending.again=true;
    await pending.read;
    return pending.next;
  }
  if(retries.get('snapshot')?.timer)recovered('snapshot');
  if(!snapshotLoaded)refreshing('fleet',true);
  const job=snapshotJob={controller:new AbortController()};
  const banner = $('fleetLoad');
  job.read=fetchJson('/api/fleet/snapshot',{signal:job.controller.signal});
  const { status, body } = await job.read;
  if(snapshotJob!==job)return;
  snapshotJob=null;
  if(!snapshotAllowed(scope)){refreshing('fleet',false);return}
  if (status !== 200 || !body || !Array.isArray(body.peers)) {
    clearSnapshotTimer(); // the bounded retry subsumes any queued events
    refreshing('fleet',true);
    clearLimits();
    resetPanel();
    $('daemonLabel').textContent = 'daemon unreachable';
    retryRead('snapshot',loadSnapshot);
    return;
  }
  recovered('snapshot');
  snapshotLoaded=true;
  refreshing('fleet',false);
  banner.hidden = body.peers.length > 0;
  banner.textContent = banner.hidden ? '' : 'No peers';
  state.peers = body.peers.filter(p=>p && typeof p.personality==='string' && p.personality && (full || (!isSystemPeer(p) && !isHumanPeer(p))));
  if(confirmation&&confirmation.route!==commandRoute(confirmation.peer)){
    confirmation=null;
    $('confirmControl').close();
    showSendError('Runtime changed. Check the chat and confirm again.');
  }
  loadLimits(false);
  if(state.selected && !allowed(state.selected)) $('back').click();
  for(const peer of state.previews.keys())if(!allowed(peer))state.previews.delete(peer);
  if(!previewStarted)requestPreviews();
  if(warmJob&&!allowed(warmJob.peer))cancelWarm();
  for(const pool of [warmPages,parked])for(const key of pool.keys())if(!allowed(key))pool.delete(key);
  if (body.version) $('daemonLabel').textContent = `daemon ${body.version}`;
  renderPeers();
  renderChatHeader();
  openPendingReply();
  if(job.again)job.next=loadSnapshot();
}
window.addEventListener('gate-suspend',()=>{
  const job=snapshotJob;
  snapshotJob=null;
  clearSnapshotTimer();
  recovered('snapshot');
  job?.controller.abort();
  refreshing('fleet',false);
});
window.addEventListener('gate-resume',()=>{
  // The current overlay already starts the new GET before this event.
  if(!snapshotJob&&!cold())loadSnapshot();
});
