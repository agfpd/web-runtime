import { downloadOriginal } from './download.js';
import { currentFile, mediaThumb, pauseIncoming, queueIncoming, readPreview, tileRecord, trimIncoming } from './incoming.js';
import { generation, selected } from '../composer/visit.js';
import { gateLocked, pausedTab } from '../connection/gate.js';
import { full } from '../connection/profile.js';
import { endMobileEditing, goingBack, present } from '../navigation/screens.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { $ } from '../ui/dom.js';
export { forgetViewer, viewerBusy };

let viewerJob=null;
function viewerBusy(){return !!viewerJob}
function forgetViewer(){
  const job=viewerJob;
  viewerJob=null;
  $('viewerPhoto')?.removeAttribute('src');
  if(!job)return;
  job.ctl.abort();
  if(job.url)URL.revokeObjectURL(job.url);
  queueIncoming(0);
}
// Display the tile immediately; only a tap may request the larger PNG.
// Its URL belongs to this one opening, never to the tile cache.
async function enlargePhoto(peer,mid,f,valid){
  pauseIncoming();
  const job=viewerJob={ctl:new AbortController()};
  const timer=setTimeout(()=>job.ctl.abort(),30000);
  const current=()=>viewerJob===job&&!job.ctl.signal.aborted&&valid();
  try{
    let data=await readPreview(peer,mid,f,false,job.ctl.signal);
    // An interrupted tile can still hold the sole server decoder.
    if(data===429&&current()){
      await new Promise(r=>setTimeout(r,400));
      if(current())data=await readPreview(peer,mid,f,false,job.ctl.signal);
    }
    if(!current())return;
    if(typeof data==='number'||!trimIncoming(data.bytes))throw Error();
    job.url=URL.createObjectURL(data.blob);
    $('viewerPhoto').src=job.url;
  }catch{
    if(viewerJob===job&&valid()&&!$('viewerPhoto').hasAttribute('src'))$('viewerPhoto').alt='Не удалось открыть фото';
  }
  finally{clearTimeout(timer)}
}
$('log').addEventListener('click',e=>{
  const el=e.target.closest('.open-photo');
  if(!el||!el.isConnected||!e.isTrusted)return;
  const img=el.querySelector('.photo');
  const peer=selectedPeer,epoch=generation,family=receiptScope;
  if(!selected(peer,epoch)||gateLocked()||document.hidden||el.disabled)return;
  const row=el.classList.contains('granted')?el.closest('.incoming-files'):null;
  const mid=Number(row?.dataset.row),index=Number(el.dataset.index);
  const f=row&&currentFile(peer,mid,index);
  const token=f?.token;
  const cached=f&&tileRecord(peer,mid,f);
  if(row?(!cached||(!cached.missing&&cached.url!==img.src)):!img.src)return;
  // The lazy thumbnail may still be loading on the first tap.
  endMobileEditing();
  forgetViewer();
  $('viewerPhoto').alt='Loading photo…';
  if(img.src)$('viewerPhoto').src=img.src.replace(/\?thumb=1$/,'');
  $('downloadPhoto').hidden=true;
  $('downloadPhoto').onclick=null;
  $('savePhoto').hidden=true;
  $('savePhoto').removeAttribute('href');
  present($('viewer'));
  if(row){
    // Sealing a turn can replace the whole nested card, even for the
    // same delivery. Require the replacement *and* the exact live grant.
    const mounted=()=>el.isConnected||mid<0&&$('log').querySelector('.iap-files[data-row="'+mid+'"]');
    const valid=()=>$('viewer')?.open&&mounted()&&family===receiptScope&&selected(peer,epoch)&&
      !gateLocked()&&!pausedTab()&&currentFile(peer,mid,index)?.token===token;
    const button=$('downloadPhoto');
    button.hidden=false;
    button.onclick=e=>valid()&&downloadOriginal(e,button,mid,index);
    if(mediaThumb())enlargePhoto(peer,mid,f,valid);
  }else if(full){
    const save=$('savePhoto');
    save.href=img.src.replace(/\?thumb=1$/,'')+'?download=1';save.textContent='⬇ '+img.alt;save.hidden=false;
  }
});
$('viewerPhoto').onload=()=>{$('viewerPhoto').alt='Your photo'};
$('viewerPhoto').onerror=()=>{$('viewerPhoto').alt='Photo unavailable · close and try again'};
$('closePhoto').onclick=()=>$('viewer').close();
// Only the fitted photo surface claims a one-finger pull. Leave the
// dialog modal (and the chat inert) until the initiating touch ends.
for(const [dialog,surface] of [[$('viewer'),$('viewerPhoto')],[$('draftPhoto'),$('draftFrame')]]){
  let pull,returning;
  const reduced=matchMedia('(prefers-reduced-motion:reduce)');
  const eligible=()=>dialog.open&&dialog.isConnected&&!gateLocked()&&!document.hidden&&
    !goingBack&&(!window.visualViewport||visualViewport.scale===1)&&!surface.querySelector('.zoom');
  function reset(animate=false){
    const from=surface.style.transform;
    returning?.cancel();
    pull=null;
    dialog.classList.remove('pulling');
    dialog.style.removeProperty('--shade');
    surface.style.removeProperty('transform');
    if(animate&&from&&dialog.open&&!reduced.matches&&surface.animate)
      returning=surface.animate([{transform:from},{transform:'none'}],{duration:150,easing:'ease-out'});
  }
  surface.addEventListener('touchstart',e=>{
    reset();
    const t=e.touches[0];
    if(e.touches.length!==1||t.clientX<=24||!eligible())return;
    pull={id:t.identifier,x:t.clientX,y:t.clientY,time:e.timeStamp,dy:0,height:dialog.clientHeight};
  },{passive:true});
  window.addEventListener('touchstart',e=>{
    if(pull&&e.touches.length>1)reset();
  },{capture:true,passive:true});
  surface.addEventListener('touchmove',e=>{
    if(!pull)return;
    const t=e.touches[0];
    if(e.touches.length!==1||t.identifier!==pull.id||!eligible()||!e.cancelable)return reset();
    const dx=t.clientX-pull.x,dy=t.clientY-pull.y;
    if(!pull.dragging){
      if(Math.hypot(dx,dy)<9)return;
      if(dy<Math.abs(dx)*1.35)return reset();
      pull.dragging=true;
    }
    e.preventDefault();
    pull.dy=Math.max(0,dy);
    dialog.classList.add('pulling');
    dialog.style.setProperty('--shade',String(Math.max(.15,1-pull.dy/(pull.height*.46))));
    surface.style.transform='translateY('+pull.dy+'px)';
  },{passive:false});
  surface.addEventListener('touchend',e=>{
    const p=pull,t=e.changedTouches[0];
    if(!p?.dragging)return reset();
    if(e.cancelable)e.preventDefault();
    const elapsed=Math.max(1,e.timeStamp-p.time);
    const distance=t?Math.min(p.dy,t.clientY-p.y):0;
    const close=eligible()&&!e.touches.length&&t?.identifier===p.id&&
      distance>Math.abs(t.clientX-p.x)&&
      (distance>=Math.min(144,p.height*.22)||distance>=56&&distance/elapsed>.65);
    reset(!close);
    if(close)dialog.close();
  },{passive:false});
  surface.addEventListener('touchcancel',()=>reset(true),{passive:true});
  dialog.addEventListener('close',()=>reset());
  window.addEventListener('gate-suspend',()=>reset(),true);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)reset()});
}
$('viewer').onclose=e=>{
  if(e.target.open)return;
  forgetViewer();
  const download=$('downloadPhoto');
  if(download){download.hidden=true;download.onclick=null}
  const save=$('savePhoto');
  if(save){save.removeAttribute('href');save.hidden=true;save.textContent=''}
};
