import { album, reserveStill } from './album.js';
import { extOf, fileSizeText, grantedFiles, mediaHint, readableDocument } from './cards.js';
import { downloadBusy, fileHeaders, forgetPreparedFor, originalPath } from './download.js';
import { forgetMovie, movieIn } from './movie.js';
import { forgetDocument, isDocumentOpen } from './reader.js';
import { forgetViewer, viewerBusy } from './viewer.js';
import { generation, selected } from '../composer/visit.js';
import { continuousTab, gateLocked, pausedTab } from '../connection/gate.js';
import { feature, full, meta } from '../connection/profile.js';
import { journalMessage } from '../history/journal.js';
import { preserveReading, syncReading } from '../history/position.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { inboundFilesFor } from '../turns/state.js';
import { $ } from '../ui/dom.js';
import { VIDEO_EXT } from '../ui/icons.js';
export { currentFile, incomingAllowed, invalidateIncomingImage, keepPreviews, mediaThumb, pauseIncoming, previewKey, queueIncoming, readPreview, resetIncoming, thumbUnavailable, tileRecord, trimIncoming };

// Both directions use the same opaque grant as an explicit download.
// No raw /file URL, path, token or original payload is placed in the album.
const incomingCache=new Map(),visibleIncoming=new Set(),failedThumbs=new WeakMap();
const mediaThumb=()=>meta?.mediaThumb===1&&feature('mediaThumb');
let incomingJob=null,incomingTimer=0,incomingRecovery=0;
let sizeJob=null;
const sizeReads=new WeakMap(),deniedSizes=new WeakMap();
const incomingRoot=$('log');
const incomingObserver=window.IntersectionObserver&&new IntersectionObserver(entries=>{
  for(const entry of entries){
    if(entry.isIntersecting&&entry.target.isConnected)visibleIncoming.add(entry.target);
    else visibleIncoming.delete(entry.target);
  }
  queueIncoming();
},{root:incomingRoot});
// Turn patches may insert a whole block, a single step or only its files.
// The transcript's own media rows are still direct children of the log.
function* attachmentRows(nodes){
  for(const node of nodes){
    if(node.nodeType!==1)continue;
    if(node.matches('.incoming-files'))yield node;
    else if(node.childElementCount)yield* node.querySelectorAll('.iap-files');
  }
}
if(incomingObserver)new MutationObserver(records=>{
  for(const record of records){
    for(const row of attachmentRows(record.removedNodes)){
      if(movieIn(row))forgetMovie();
      forgetPreparedFor(row);
      incomingObserver.unobserve(row);visibleIncoming.delete(row);
    }
    for(const row of attachmentRows(record.addedNodes))incomingObserver.observe(row);
  }
}).observe(incomingRoot,{childList:true,subtree:true});
// A preview belongs to exactly one grant. Only the opted-in Gate can
// retain PNG bytes between views; a URL exists only while authorized.
function previewKey(peer,mid,f){
  return JSON.stringify([receiptScope,peer,mid,f.index,f.token]);
}
// Keep the retry budget with the grant, not the DOM or the evictable PNG.
// Returning to a chat or unlocking the same document must not reset it.
function tileRecord(peer,mid,f){
  const key=previewKey(peer,mid,f),failure=failedThumbs.get(f);
  return incomingCache.get(key)||(failure?.key===key?failure:null);
}
// Resolve at use time, including after each asynchronous read. A reference
// in the turn namespace never looks up or inserts a journal message.
function currentFiles(peer,mid){
  if(!Number.isSafeInteger(mid))return [];
  const m=mid<0?{peer,id:mid,files:inboundFilesFor(peer,mid)}:journalMessage(peer,mid);
  return m?grantedFiles(m):[];
}
function currentFile(peer,mid,index){
  return currentFiles(peer,mid).find(x=>x.index===index);
}
function keepPreviews(){
  return !full && !!receiptScope && meta?.sessionFamily===receiptScope &&
    window.gateKeepPreviews?.()===true;
}
function cachedTile(peer,mid,f){
  const key=previewKey(peer,mid,f),v=incomingCache.get(key);
  if(!v?.blob||peer!==selectedPeer)return null;
  const local=gateLocked()||pausedTab();
  if(!local&&!v.url){
    if(!keepPreviews())return null;
    v.url=URL.createObjectURL(v.blob);
  }
  incomingCache.delete(key);incomingCache.set(key,v);
  return {idx:f.index,src:v.url,local,size:v.size,video:VIDEO_EXT.has(extOf(f.name)),grant:true};
}
function invalidateIncomingImage(img){
  const row=img.closest('.incoming-files');
  if(!row||!row.isConnected)return;
  for(const [key,v] of incomingCache)if(v.url===img.src){
    // A well-formed header does not guarantee decodable PNG pixels.
    const file=currentFile(v.peer,v.mid,Number(img.closest('.granted')?.dataset.index));
    if(file&&mediaThumb()&&previewKey(v.peer,v.mid,file)===key)failedThumbs.set(file,{key});
    URL.revokeObjectURL(v.url);delete v.url;delete v.blob;delete v.bytes;
    img.removeAttribute('src');queueIncoming();break;
  }
}
function pauseIncoming(){
  incomingJob?.abort();incomingJob=null;
}
function resetIncoming(forget=false){
  if($('viewer')?.open)$('viewer').close();
  forgetViewer();
  clearTimeout(incomingTimer);incomingTimer=0;
  pauseIncoming();
  sizeJob?.abort();sizeJob=null;
  for(const field of incomingRoot.querySelectorAll('.incoming-files .file-size')){
    field.textContent='';
    sizeReads.delete(field);
  }
  const retain=!forget&&keepPreviews();
  for(const row of incomingRoot.querySelectorAll('.incoming-files.with-album')){
    for(const cover of row.querySelectorAll('.local-cover'))cover.remove();
    if(!retain){restoreFiles(row);continue}
    for(const img of row.querySelectorAll('.album .granted img')){
      img.alt='';img.removeAttribute('src');img.parentElement.disabled=true;
    }
  }
  for(const [key,v] of incomingCache){
    if(v.url)URL.revokeObjectURL(v.url);
    v.url=null;
    if(!retain||!v.blob)incomingCache.delete(key);
  }
}
window.addEventListener('gate-forget-previews',()=>{forgetDocument();resetIncoming(true)});
function resumeIncoming(){
  if(gateLocked()||pausedTab())return;
  for(const row of incomingRoot.querySelectorAll('.incoming-files')){
    const mid=Number(row.dataset.row);
    const files=currentFiles(selectedPeer,mid);
    if(files.length)paintIncoming(row,files);
  }
  queueIncoming();
}
function restoreFiles(row){
  if(movieIn(row))forgetMovie();
  for(const tile of row.querySelectorAll('.album>.granted'))tile.remove();
  row.querySelector('.album:empty')?.remove();
  if(!row.querySelector('.album'))row.classList.remove('with-album','photo-time','caption-time');
  for(const el of row.querySelectorAll(':scope > .bound-file,:scope > .att'))el.hidden=false;
}
function queueIncoming(delay=100){
  clearTimeout(incomingTimer);
  incomingTimer=setTimeout(pumpIncoming,delay);
}
function paintIncoming(row,files){
  const peer=selectedPeer,mid=Number(row.dataset.row);
  let grid=row.querySelector('.album'),changed=false;
  // Fill the original slots. A file without a photo suffix can still
  // have a valid raster, and an alleged photo can fail verification.
  for(const f of files){
    const image=cachedTile(peer,mid,f);
    const video=VIDEO_EXT.has(extOf(f.name));
    const cached=tileRecord(peer,mid,f);
    if(cached?.denied)thumbUnavailable(row);
    const wanted=image||video||(mediaHint(f)&&(!cached||cached.missing));
    let tile=grid?.querySelector(':scope > .granted[data-index="'+f.index+'"]');
    if(!!tile!==!!wanted){
      if(!changed)syncReading();
      changed=true;
      if(tile){tile.remove();continue}
      if(!grid){grid=document.createElement('div');grid.className='album';row.prepend(grid)}
      const template=document.createElement('template');
      template.innerHTML=album([image||{idx:f.index,video,grant:true}]);
      tile=template.content.firstElementChild.firstElementChild;
      grid.insertBefore(tile,[...grid.children].find(el=>+el.dataset.index>f.index)||null);
    }
    if(!tile)continue;
    const img=tile.querySelector('img.photo');
    if(image?.src&&!image.local&&img.src!==image.src){
      if(!video&&image.size){
        if(!changed&&grid.childElementCount===1){syncReading();changed=true}
        reserveStill(img,image.size);
      }
      img.src=image.src;
      img.parentElement.disabled=false;
    }else if(!image&&img.hasAttribute('src')){
      img.removeAttribute('src');
      img.parentElement.disabled=true;
    }
    tile.classList.toggle('missing-thumb',!!cached?.missing);
    if(video||cached?.missing)img.parentElement.disabled=gateLocked()||pausedTab();
  }
  if(!changed)return;
  if(grid?.childElementCount){
    const paired=[0,4,2][grid.childElementCount%3];
    [...grid.children].forEach((tile,i)=>tile.classList.toggle('pair',i<paired));
  }else grid?.remove();
  row.classList.toggle('with-album',!!grid?.childElementCount);
  let stamp=grid?.childElementCount&&row.classList.contains('out')&&!row.querySelector('.mtopic,.thumb-error,.file-card');
  for(const el of row.querySelectorAll(':scope > .bound-file,:scope > .att')){
    el.hidden=!!grid?.querySelector(':scope > .granted[data-index="'+el.dataset.index+'"]');
    if(!el.hidden)stamp=false;
  }
  const caption=!!row.querySelector('.mtext:not(:empty)');
  row.classList.toggle('caption-time',!!stamp&&caption);
  row.classList.toggle('photo-time',!!stamp&&!caption);
  preserveReading();
}
function trimIncoming(reserve=0){
  let bytes=0;
  for(const v of incomingCache.values())bytes+=v.bytes||0;
  for(const [token,v] of incomingCache){
    if(bytes+reserve<=40*1024*1024&&incomingCache.size<100)break;
    if(v.url&&$('viewerPhoto')?.getAttribute('src')===v.url)continue;
    const row=v.peer===selectedPeer&&incomingRoot.querySelector('.incoming-files[data-row="'+v.mid+'"]');
    if(row&&(visibleIncoming.has(row)||movieIn(row)))continue;
    if(v.blob){
      if(v.url)URL.revokeObjectURL(v.url);
      bytes-=v.bytes;
      if(row){syncReading();restoreFiles(row);preserveReading()}
    }
    incomingCache.delete(token);
  }
  return bytes+reserve<=40*1024*1024&&incomingCache.size<100;
}
function incomingAllowed(){
  return !gateLocked()&&!pausedTab()&&navigator.onLine!==false&&
    (full||!!receiptScope&&meta?.sessionFamily===receiptScope&&
      (!window.gateVerifiedFamily||window.gateVerifiedFamily===receiptScope));
}
function pumpIncoming(){
  incomingTimer=0;
  const peer=selectedPeer,epoch=generation,family=receiptScope;
  if(!peer||!selected(peer,epoch)||!feature('files')||!incomingAllowed()||incomingJob||viewerBusy()||!incomingRoot.isConnected)return;
  if(isDocumentOpen())return;
  if(downloadBusy()){queueIncoming(400);return}
  // The observer watches whole rows. A long caption can be on screen
  // while its album is behind the header; probe the actual tile first.
  const bounds=incomingRoot.getBoundingClientRect();
  const top=Math.max(bounds.top,$('chatHeader').getBoundingClientRect().bottom);
  const bottom=Math.min(bounds.bottom,$('composerWrap').getBoundingClientRect().top);
  let fallback,wait=Infinity;
  for(const row of visibleIncoming){
    if(!row.isConnected)continue;
    const mid=Number(row.dataset.row);
    const files=currentFiles(peer,mid);
    if(!files.length)continue;
    paintIncoming(row,files);
    for(const f of files){
      if(readableDocument(f.name))continue;
      const record=tileRecord(peer,mid,f);
      if(record){
        if(record.retryAt){
          const remaining=record.retryAt-performance.now();
          if(remaining>0){wait=Math.min(wait,remaining);continue}
        }else if(record.recoverAfter==null||record.recoverAfter>=incomingRecovery)continue;
      }
      const tile=row.querySelector('.album>.granted[data-index="'+f.index+'"]')?.getBoundingClientRect();
      if(tile&&tile.bottom>top&&tile.top<bottom&&tile.right>bounds.left&&tile.left<bounds.right){
        fetchIncoming(row,peer,epoch,family,mid,f);
        return;
      }
      fallback??={row,mid,f};
    }
  }
  if(wait<Infinity)queueIncoming(wait);
  else if(fallback)fetchIncoming(fallback.row,peer,epoch,family,fallback.mid,fallback.f);
  else if(!sizeJob&&!document.hidden&&!document.querySelector('dialog[open]'))
    pumpSizes(peer,epoch,family,bounds,top,bottom);
}
// A long row can stay intersecting while individual cards scroll into view.
// Never postpone a pending thumbnail, or open a second metadata slot.
function checkVisibleSizes(){
  if(!incomingTimer&&!sizeJob&&visibleIncoming.size)queueIncoming();
}
incomingRoot.addEventListener('scroll',checkVisibleSizes,{passive:true});
window.addEventListener('resize',checkVisibleSizes);
window.visualViewport?.addEventListener('resize',checkVisibleSizes);
document.addEventListener('close',checkVisibleSizes,true);
function pumpSizes(peer,epoch,family,bounds,top,bottom){
  if(top>=bottom)return;
  let wait=Infinity;
  for(const row of visibleIncoming){
    if(!row.isConnected)continue;
    const mid=Number(row.dataset.row);
    const files=currentFiles(peer,mid);
    for(const button of row.querySelectorAll('.bound-file[data-index]')){
      const field=button.querySelector('.file-size');
      if(!field)continue;
      const f=files.find(x=>x.index===Number(button.dataset.index));
      const key=f&&previewKey(peer,mid,f);
      const previous=sizeReads.get(field);
      if(previous&&previous.key!==key){field.textContent='';sizeReads.delete(field)}
      if(!f||button.disabled||button.hidden||mediaHint(f)||deniedSizes.get(f)===key||tileRecord(peer,mid,f)?.denied)continue;
      const retry=previous?.key===key;
      if(retry&&!previous.retryAt)continue;
      const rect=button.getBoundingClientRect();
      if(!rect.width||!rect.height||rect.bottom<=top||rect.top>=bottom||rect.right<=bounds.left||rect.left>=bounds.right)continue;
      if(retry&&previous.retryAt>performance.now()){
        wait=Math.min(wait,previous.retryAt-performance.now());
        continue;
      }
      fetchSize(field,peer,epoch,family,mid,f,key,retry);
      return;
    }
  }
  if(wait<Infinity)queueIncoming(wait);
}
// One display-only hint per visible grant. No original or decoder, no
// fallback to a larger read, no dependency from explicit opens or saves.
async function fetchSize(field,peer,epoch,family,mid,f,key,retry){
  const ctl=sizeJob=new AbortController(),{token,index}=f;
  const timer=setTimeout(()=>ctl.abort(),6000);
  try{
    const r=await fetch(originalPath(peer,mid,f)+'?size=1',{
      headers:fileHeaders(peer),cache:'no-store',redirect:'error',priority:'low',signal:ctl.signal
    }).catch(()=>null);
    r?.body?.cancel().catch(()=>{});
    if(r?.status===401||r?.status===403||r?.status===404)deniedSizes.set(f,key);
    if(sizeJob!==ctl||!field.isConnected||!selected(peer,epoch)||family!==receiptScope||
       !incomingAllowed()||document.hidden||currentFile(peer,mid,index)?.token!==token)return;
    const transient=!r||r.status===408||r.status===429||r.status>=500;
    sizeReads.set(field,{key,retryAt:!retry&&transient?performance.now()+1200:0});
    const bytes=r?.headers.get('X-File-Size');
    if(!ctl.signal.aborted&&r?.status===200&&r.headers.get('Content-Length')==='0'&&
       /^[1-9]\d{0,7}$/.test(bytes)&&Number(bytes)<=52428800)field.textContent=fileSizeText(Number(bytes));
  }finally{
    clearTimeout(timer);
    if(sizeJob===ctl){sizeJob=null;checkVisibleSizes()}
  }
}
// Both image sizes are re-encoded PNGs under the same grant. A failed
// thumbnail never authorizes a larger preview or an original.
async function readPreview(peer,mid,f,thumb,signal,page=0){
  const r=await fetch(originalPath(peer,mid,f)+(page?'?page='+page:thumb?'?thumb=1':'?preview=1'),{
    headers:fileHeaders(peer),signal,cache:'no-store',redirect:'error'
  }).catch(()=>null);
  if(!r)return 0;
  if(r.status!==200)return r.status;
  const size=Number(r.headers.get('Content-Length'));
  const pages=r.headers.get('X-PDF-Pages');
  if(page&&(!/^[1-9]\d{0,4}$/.test(pages)||Number(pages)<page))throw Error();
  if(r.headers.get('X-Photo-Preview')!=='png'||r.headers.get('Content-Type')!=='application/octet-stream'||
     !/^attachment;/.test(r.headers.get('Content-Disposition'))||!Number.isSafeInteger(size)||size<33||size>20*1024*1024)throw Error();
  const bytes=await r.arrayBuffer().catch(()=>null);
  if(!bytes)return 0;
  const b=new Uint8Array(bytes);
  if(signal.aborted||size!==b.length||![137,80,78,71,13,10,26,10].every((v,i)=>b[i]===v))throw Error();
  const header=new DataView(b.buffer);
  const w=header.getUint32(16),h=header.getUint32(20),edge=thumb?640:2048;
  if(!w||!h||w>edge||h>edge)throw Error();
  return {blob:new Blob([b],{type:'image/png'}),size:{w,h},bytes:Math.max(size,4*w*h),pages:Number(pages)};
}
function thumbUnavailable(row){
  const meta=row?.querySelector('.mmeta');
  if(!meta||meta.querySelector('.thumb-error'))return;
  const hint=document.createElement('span');
  hint.className='thumb-error';
  hint.textContent=' · Миниатюра недоступна. Обновите страницу.';
  row.classList.remove('photo-time','caption-time');
  meta.append(hint);
}
async function fetchIncoming(row,peer,epoch,family,mid,f){
  const ctl=incomingJob=new AbortController();
  const {token,index}=f,thumb=mediaThumb(),key=previewKey(peer,mid,f);
  const timer=setTimeout(()=>ctl.abort(),30000);
  const current=()=>incomingJob===ctl&&incomingRoot.isConnected&&selected(peer,epoch)&&
    family===receiptScope&&incomingAllowed()&&currentFile(peer,mid,index)?.token===token;
  let delay=0,missing=thumb&&mediaHint(f)&&!VIDEO_EXT.has(extOf(f.name)),denied=false,transient=false;
  try{
    const data=await readPreview(peer,mid,f,thumb,ctl.signal);
    // Gate may already have synchronously discarded the preview lease
    // while returning this denial. Retain only the negative grant marker.
    if(thumb&&(data===401||data===403))failedThumbs.set(f,{key,denied:true});
    if(!current())return;
    if(typeof data==='number'){
      if(!thumb&&data===429){delay=1200;return}
      denied=thumb&&(data===403||data===401);
      if(denied){missing=false;thumbUnavailable(row)}
      transient=data===0||data===408||data===429||data>=500;
      throw Error();
    }
    if(!trimIncoming(data.bytes))throw Error();
    failedThumbs.delete(f);
    incomingCache.set(key,{peer,mid,...data,url:URL.createObjectURL(data.blob)});
  }catch{
    if(current()){
      const failure={peer,mid,key,missing,denied};
      if(thumb){
        // One delayed read, then at most one more on recovery. Never
        // retry invalid bytes, denied or revoked grants, or change size.
        const prior=tileRecord(peer,mid,f);
        if(transient&&!prior)failure.retryAt=performance.now()+1200;
        else if(transient&&prior?.retryAt)failure.recoverAfter=incomingRecovery;
        failedThumbs.set(f,failure);
      }
      if(trimIncoming())incomingCache.set(key,failure);
    }
  }finally{
    clearTimeout(timer);
    if(incomingJob===ctl){incomingJob=null;queueIncoming(delay)}
  }
}
function recoverIncoming(){
  if(!incomingAllowed())return;
  incomingRecovery++;
  resumeIncoming();
}
window.addEventListener('online',recoverIncoming);
window.addEventListener('gate-resume',recoverIncoming);
window.addEventListener('pageshow',resumeIncoming);
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)sizeJob?.abort();
  else if(continuousTab())checkVisibleSizes();
  else resumeIncoming();
});
