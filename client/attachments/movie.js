import { downloadOriginal, finishDownload, forgetPreparedFor } from './download.js';
import { previewKey } from './incoming.js';
import { gateLocked } from '../connection/gate.js';
import { endMobileEditing, present } from '../navigation/screens.js';
import { selectedPeer } from '../navigation/select.js';
import { $ } from '../ui/dom.js';
export { forgetMovie, movieIn, movieLoading, movieNotice, movieOriginal, movieType, openMovie, showMovie };

// One in-memory decoder. Never point the native media stack at an authenticated URL.
let movie=null;
function movieIn(row){return !!movie&&row.contains(movie.button)}
function movieLoading(ctl){return movie?.ctl===ctl}
function movieOriginal(key){return movie?.key===key&&$('movieViewer').open?movie.blob:null}
function forgetMovie(){
  if(!movie)return;
  const {video,url,button,expand,ctl}=movie;
  ctl.abort();
  finishDownload(ctl);
  movie=null;
  if($('movieViewer')?.open)$('movieViewer').close();
  if(video){
    video.onerror=video.onloadedmetadata=video.onseeked=video.ontimeupdate=null;
    video.pause();
    video.removeAttribute('src');video.load();video.remove();
    URL.revokeObjectURL(url);
  }
  expand.hidden=true;
  button.parentElement?.classList.remove('playing');
  if($('downloadMovie'))$('downloadMovie').onclick=null;
  $('moviePoster')?.removeAttribute('src');
}
function openMovie(button,mid,f,ctl){
  forgetMovie();
  movie={button,ctl,key:previewKey(selectedPeer,mid,f),expand:button.parentElement.querySelector('.movieExpand')};
  $('downloadMovie').hidden=true;
  $('downloadMovie').onclick=e=>downloadOriginal(e,$('downloadMovie'),mid,f.index);
  const poster=button.querySelector('img.photo')?.src;
  $('moviePoster').hidden=!poster;
  if(poster)$('moviePoster').src=poster;
  $('movieLoading').hidden=false;
  $('movieStatus').textContent='Загрузка';
  $('movieStatus').setAttribute('aria-busy','true');
  endMobileEditing();
  present($('movieViewer'));
}
function movieNotice(text){
  $('movieLoading').hidden=!text;
  $('movieStatus').removeAttribute('aria-busy');
  $('movieStatus').textContent=text;
  $('downloadMovie').hidden=!movie.blob;
}
function showMovie(button,blob,type){
  movie.blob=blob;
  const failed='Не удалось воспроизвести видео';
  if(!type)return movieNotice(failed);
  movieNotice('');
  const video=document.createElement('video');
  video.playsInline=true;video.controls=true;video.disablePictureInPicture=true;
  if($('moviePoster').src)video.poster=$('moviePoster').src;
  video.disableRemotePlayback=true;video.setAttribute('controlslist','nodownload noremoteplayback');
  video.setAttribute('aria-label',button.getAttribute('aria-label'));
  const url=URL.createObjectURL(blob.slice(0,blob.size,type));
  Object.assign(movie,{video,url});
  // Never fight an intentional scrub or playback change.
  for(const event of ['play','pointerdown','keydown','touchstart']){
    video.addEventListener(event,()=>{if(movie?.video===video)movie.still=null},true);
  }
  video.onerror=()=>{
    if(movie?.video!==video)return;
    if(!$('movieViewer').open)return forgetMovie();
    movieNotice(failed);
    video.remove();
  };
  $('movieViewer').append(video);
  video.src=url;
  // Some engines require a second gesture after the authenticated fetch.
  video.play().catch(()=>{/* native controls remain available */});
}
// A WebKit decoder may silently jump to the previous seek position on
// presentation changes. The only event can be timeupdate, after layout.
// Carry a paused frame across rapid open/close, not across a user gesture.
function moveMovie(parent,settle=false){
  const {video}=movie;
  const at=movie.still??video.currentTime;
  movie.still=video.paused?at:null;
  let retries=2;
  video.onseeked=video.ontimeupdate=()=>{
    if(movie?.video!==video||movie.still===null||!video.paused||video.seeking||!video.readyState)return;
    if(Math.abs(video.currentTime-movie.still)>.001&&retries>0){
      retries--;
      video.currentTime=movie.still;
    }
  };
  video.onloadedmetadata=()=>{
    video.onloadedmetadata=null;
    if(movie?.video===video&&at>0)video.currentTime=at;
  };
  if(parent.moveBefore)parent.moveBefore(video,null);
  else {
    parent.append(video);
    // Settle on the decoded frame for the captured time on the first
    // pause as well. A held playback frame can otherwise differ by one.
    if(settle&&video.readyState>=1&&at>0)video.currentTime=at;
  }
}
$('log').addEventListener('click',e=>{
  if(!movie||!e.isTrusted||gateLocked()||document.hidden||e.target!==movie.expand)return;
  const {video}=movie,paused=video.paused;
  endMobileEditing();
  video.controls=true;
  moveMovie($('movieViewer'));
  present($('movieViewer'));
  if(!paused)video.play().catch(()=>{});
});
$('movieClose').onclick=()=>$('movieViewer').close();
$('movieViewer').onclose=()=>{
  if(!movie||$('movieViewer').open)return;
  forgetPreparedFor($('downloadMovie'));
  if(!movie.video||!$('movieViewer').contains(movie.video)||!movie.button.isConnected)return forgetMovie();
  const playing=!movie.video.paused;
  movie.video.pause();
  // A phone's two- or three-column tile is too small for native controls.
  // Leave a paused frame with one hit target to reopen this same decoder.
  movie.video.controls=movie.button.parentElement.matches(':only-child');
  movie.button.parentElement.classList.add('playing');
  movie.expand.hidden=false;
  moveMovie(movie.button.parentElement,playing);
};
async function movieType(blob,ext){
  const bytes=new Uint8Array(await blob.slice(0,16).arrayBuffer());
  if(bytes.length<16)return '';
  if(ext==='webm')return new DataView(bytes.buffer).getUint32(0)===0x1a45dfa3?'video/webm':'';
  if(String.fromCharCode(...bytes.slice(4,8))!=='ftyp')return '';
  const size=new DataView(bytes.buffer).getUint32(0);
  return size>=16&&size<=blob.size?(ext==='mov'?'video/quicktime':'video/mp4'):'';
}
