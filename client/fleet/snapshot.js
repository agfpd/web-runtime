import { cold } from '../app/bootstrap.js';
import { revalidateConfirmation } from '../composer/send.js';
import { gateLocked, pausedTab } from '../connection/gate.js';
import { allowed, full, meta } from '../connection/profile.js';
import { refreshing } from '../connection/refresh.js';
import { recovered, retryRead, retryScheduled } from '../connection/retries.js';
import { fetchJson } from '../connection/transport.js';
import { renderChatHeader } from '../dialog/header.js';
import { resetPanel } from './activity.js';
import { renderPeers } from './directory.js';
import { clearLimits, loadLimits } from './limits.js';
import { syncPreviews } from './previews.js';
import { pruneWarmPeers } from '../history/warm.js';
import { selectedPeer } from '../navigation/select.js';
import { openPendingReply } from '../push/route.js';
import { receiptScope } from '../receipts/vault.js';
import { $ } from '../ui/dom.js';
export { fleetPeer, fleetPeers, isHumanPeer, isSystemPeer, loadSnapshot, scheduleSnapshotRefetch, snapshotAllowed };

// ── fleet panel ──────────────────────────────────────────────────────────────
let snapshotJob=null, fleetRefetch=null, snapshotLoaded=false;
let peerRows=Object.freeze([]);
function fleetPeers(){return peerRows}
function fleetPeer(peer){return peerRows.find(p=>p.personality===peer)}
function isSystemPeer(p){return p.intelligence==='absent'}
function isHumanPeer(p){return p.intelligence==='natural'}
function snapshotAllowed(scope){
  return scope&&scope===receiptScope&&!gateLocked()&&(full||
    scope===meta?.sessionFamily&&(!window.gateVerifiedFamily||window.gateVerifiedFamily===scope));
}
function clearSnapshotTimer(){
  clearTimeout(fleetRefetch);
  fleetRefetch=null;
}
function scheduleSnapshotRefetch() {
  if (fleetRefetch||snapshotJob?.again||retryScheduled('snapshot')||!snapshotAllowed(receiptScope)) return;
  fleetRefetch = setTimeout(() => { fleetRefetch = null; loadSnapshot(); }, 700);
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
  if(retryScheduled('snapshot'))recovered('snapshot');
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
  // In the full profile keep system and human peers for non-chat surfaces.
  peerRows=Object.freeze(body.peers.filter(p=>p && typeof p.personality==='string' &&
    p.personality && (full || (!isSystemPeer(p) && !isHumanPeer(p)))));
  revalidateConfirmation();
  loadLimits(false);
  if(selectedPeer && !allowed(selectedPeer)) $('back').click();
  syncPreviews();
  pruneWarmPeers();
  if (body.version) $('daemonLabel').textContent = `daemon ${body.version}`;
  renderPeers();
  renderChatHeader(selectedPeer);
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
