import { gateLocked, localOnly } from '../connection/gate.js';
import { allowed, meta } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { renderPeers } from './directory.js';
import { receiptScope } from '../receipts/vault.js';
export { clearPreviews, livePreview, peerPreview, requestPreviews, syncPreviews };

// Only the server projection can populate the list. Invalidate an in-flight
// page on a live delivery; never borrow text from an unscoped replay or draft.
const previews=new Map();
let previewEpoch=0,previewTimer,previewStarted=false,previewActive=false;
function peerPreview(peer){return previews.get(peer)}
function syncPreviews(){
  for(const peer of previews.keys())if(!allowed(peer))previews.delete(peer);
  if(!previewStarted)requestPreviews();
}
function clearPreviews(){
  if(localOnly())return;
  ++previewEpoch;
  clearTimeout(previewTimer);
  previewStarted=false;
  previews.clear();
  renderPeers();
}
function requestPreviews(){
  if(meta?.chatPreviews!==1||!receiptScope||gateLocked())return;
  previewStarted=true;
  ++previewEpoch;
  clearTimeout(previewTimer);
  if(!previewActive)previewTimer=setTimeout(refreshPreviews,80);
}
async function refreshPreviews(){
  const ticket=previewEpoch,scope=receiptScope,baseline=new Map(previews);
  previewActive=true;
  try{
    const {status,body}=await fetchJson('/api/chat-previews');
    if(ticket!==previewEpoch||receiptScope!==scope||gateLocked())return;
    for(const [peer,m] of baseline)if(previews.get(peer)===m)previews.delete(peer);
    if(status===200&&Array.isArray(body?.previews)){
      for(const m of body.previews)if(allowed(m.peer)&&m.id>(previews.get(m.peer)?.id||0))previews.set(m.peer,m);
    } else previewStarted=false;
    renderPeers();
  }finally{
    previewActive=false;
    if(ticket!==previewEpoch&&previewStarted)requestPreviews();
  }
}
function livePreview(m){
  if(m.previewSafe!==true||!allowed(m.peer)||m.kind||typeof m.text!=='string'||!Number.isSafeInteger(m.id)||m.id<=(previews.get(m.peer)?.id||0))return;
  previews.set(m.peer,{peer:m.peer,id:m.id,ts:m.ts,dir:m.dir,text:Array.from(m.text.trim().replace(/\s+/g,' ').slice(0,321)).slice(0,160).join('')});
  renderPeers();
}
