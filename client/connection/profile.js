import { fleetPeers } from '../fleet/snapshot.js';
import { blockVault, openVault, receiptScope, restorePending } from '../receipts/vault.js';
import { placeSpinner } from '../settings/settings.js';
import { $ } from '../ui/dom.js';
export { allowed, feature, full, loadMeta, meta, ownerHeaders };

// ── meta ──────────────────────────────────────────────────────────────────────
// The server controls the API. UI profiles only decide which controls and
// transports to use. Never infer full access from a missing gateway field.
let full = false, meta = null;
function feature(name) { return full || meta?.ownerFeatures?.[name]===1 }
function allowed(peer) {
  return !!receiptScope && fleetPeers().some(p=>p.personality===peer);
}
function ownerHeaders(peer) {
  return full ? {'X-Iapeer-Peer':peer} : {'X-Owner':'1'};
}
async function loadMeta(body,valid) {
  if(typeof body.owner!=='string'||!body.owner)return false;
  const gate = window.gateReady===true;
  if(gate ? body.accessProfile!=='gate-v1'||typeof body.sessionFamily!=='string'||!/^[0-9a-f]{32}$/.test(body.sessionFamily)
          : body.accessProfile!=='console-v1')return false;
  full=!gate;
  const scope=full?'owner:'+body.owner:body.sessionFamily;
  const hex=!full && body.pendingKey;
  delete body.pendingKey;
  const current=()=>valid()&&(!gate||!window.gateVerifiedFamily||window.gateVerifiedFamily===scope)&&
    (!receiptScope||scope===receiptScope);
  if(!current())return false;
  let restored=[];
  if(!receiptScope && hex!==undefined && !full){
    if(typeof hex!=='string'||!/^[0-9a-f]{64}$/.test(hex))return false;
    try{restored=await openVault(hex,scope)}
    catch{ blockVault() }
  }
  if(!$('input')||!current())return false;
  await restorePending(scope,restored,current);
  if(!current())return false;
  meta=Object.freeze(body);
  $('ownerLabel').textContent = 'owner: '+body.owner;
  $('daemonLabel').textContent = body.daemon?.version ? 'daemon '+body.daemon.version : 'daemon: ?';
  if(gate&&!feature('files')){
    $('attachBtn').title='attach photos';
    $('attachBtn').setAttribute('aria-label','attach photos');
    $('dropOverlay').textContent='drop photos to attach';
  }
  document.body.dataset.access=full?'console':'gate';
  placeSpinner();
  return true;
}
