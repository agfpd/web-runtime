import { draftStage, familyForPhoto } from './staging.js';
import { draftFiles } from '../composer/drafts.js';
import { selected } from '../composer/visit.js';
import { gateLocked } from '../connection/gate.js';
import { endMobileEditing, present } from '../navigation/screens.js';
import { $ } from '../ui/dom.js';
export { closeDraftPhoto, openDraftPhoto };

// Preview the cleaned image or the actual local movie. Never fetch a
// staged copy, embed an authenticated URL, or play without a user tap.
let draftUrl=null;
function closeDraftPhoto(){
  const dialog=$('draftPhoto');
  if(dialog?.open)dialog.close();
  $('draftImage')?.removeAttribute('src');
  const video=$('draftVideo');
  if(video?.hasAttribute('src')){
    video.onerror=null;video.pause();video.removeAttribute('src');video.load();
  }
  if(draftUrl)URL.revokeObjectURL(draftUrl);
  draftUrl=null;
}
$('draftClose').onclick=closeDraftPhoto;
$('draftPhoto').onclose=e=>{if(!e.target.open)closeDraftPhoto()};
function openDraftPhoto(f,i,epoch){
  const j=draftStage(f),dialog=$('draftPhoto');
  if(!dialog||dialog.open||!j?.blob||!selected(j.peer,epoch)||gateLocked()||document.hidden||
     draftFiles[i]!==f||j.family!==familyForPhoto())return;
  const img=$('draftImage'),video=$('draftVideo');
  endMobileEditing();
  $('draftFrame').hidden=$('draftZoom').hidden=!!j.video;
  video.hidden=!j.video;
  $('draftFallback').hidden=true;
  img.classList.remove('zoom');
  img.style.width='';
  $('draftZoom').textContent='Увеличить';
  $('draftIndex').textContent=(i+1)+' / '+draftFiles.length;
  draftUrl=URL.createObjectURL(j.blob);
  if(j.video){
    video.onerror=()=>{video.hidden=true;$('draftFallback').hidden=false};
    video.src=draftUrl;
  }else img.src=draftUrl;
  present(dialog);
  if(j.video)video.play().catch(()=>{/* retain the native play affordance */});
}
function zoomDraft(e){
  const img=$('draftImage'),frame=$('draftFrame');
  if(!img?.naturalWidth||!draftUrl)return;
  const r=img.getBoundingClientRect();
  const x=e.target===img?e.clientX-r.left:r.width/2;
  const y=e.target===img?e.clientY-r.top:r.height/2;
  const zoom=img.classList.toggle('zoom');
  img.style.width=zoom?Math.max(r.width*3,Math.min(img.naturalWidth,frame.clientWidth*3))+'px':'';
  $('draftZoom').textContent=zoom?'Целиком':'Увеличить';
  frame.scrollLeft=zoom?x*img.width/r.width-frame.clientWidth/2:0;
  frame.scrollTop=zoom?y*img.height/r.height-frame.clientHeight/2:0;
}
$('draftZoom').onclick=$('draftImage').onclick=zoomDraft;
