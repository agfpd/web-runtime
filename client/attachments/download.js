import { extOf, fileLabel } from './cards.js';
import { currentFile, previewKey, resetIncoming } from './incoming.js';
import { forgetMovie, movieLoading, movieNotice, movieOriginal, movieType, openMovie, showMovie } from './movie.js';
import { forgetDocument, iosFiles, openDocument } from './reader.js';
import { showSendError } from '../composer/drafts.js';
import { generation, selected } from '../composer/visit.js';
import { gateLocked } from '../connection/gate.js';
import { feature, full, ownerHeaders } from '../connection/profile.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { $ } from '../ui/dom.js';
import { VIDEO_EXT } from '../ui/icons.js';
export { cleanFilename, downloadBusy, downloadOriginal, fileHeaders, finishDownload, forgetPrepared, forgetPreparedFor, originalPath, readOriginal, saveBlob, stopDownload };

let prepared=null, downloadJob=null;
const downloads=new Set();
function downloadBusy(){return !!downloadJob}
function forgetPrepared(){
  if(!prepared)return;
  clearTimeout(prepared.timer);
  prepared.button.textContent=prepared.label;
  prepared=null;
}
function forgetPreparedFor(container){
  if(prepared&&container?.contains(prepared.button))forgetPrepared();
}
function finishDownload(ctl){
  if(downloadJob===ctl)downloadJob=null;
}
function offerSave(button,label,file){
  forgetPrepared();
  prepared={button,label,file,timer:setTimeout(forgetPrepared,60000)};
  button.textContent='Share / Save to Files…';
}
function saveBlob(blob,name){
  const a=document.createElement('a');
  a.download=name;
  const url=a.href=URL.createObjectURL(blob);
  downloads.add(url);
  a.click();
  setTimeout(()=>{if(downloads.delete(url))URL.revokeObjectURL(url)},1000);
}
function stopDownload(){
  forgetDocument();forgetMovie();forgetPrepared();
  for(const url of downloads)URL.revokeObjectURL(url);
  downloads.clear();
  downloadJob?.abort();
  downloadJob=null;
  resetIncoming();
}
function originalPath(peer,mid,f){
  const ref=mid<0?'i'+(-mid):mid;
  return '/api/owner-file/'+encodeURIComponent(peer)+'/'+ref+'/'+f.index+'/'+f.token;
}
function fileHeaders(peer){
  return full?ownerHeaders(peer):{'X-Session-Family':receiptScope,'X-Owner':'1'};
}
function cleanFilename(name){
  return name.replace(/[\p{Cc}\p{Cf}\/\\":]/gu,'_').replace(/^\.+/,'').trim()||'attachment';
}
// Preserve common document suffixes, not macro-enabled or executable formats.
const DOWNLOAD_EXT=new Set(['txt','md','markdown','pdf','docx','xlsx','pptx','csv','tsv','rtf','odt','ods','odp',
  'log','json','jsonl','png','jpg','jpeg','webp','gif','mp3','mp4','mov','m4v','wav','ogg','m4a','webm','zip','bin']);
function downloadName(filename){
  const name=cleanFilename(fileLabel(filename));
  return DOWNLOAD_EXT.has(extOf(name))?name:name+'.bin';
}
async function readOriginal(peer,mid,f,signal){
  const r=await fetch(originalPath(peer,mid,f),{
    headers:fileHeaders(peer),redirect:'error',cache:'no-store',signal
  });
  if(!r.ok)throw Object.assign(Error(),{status:r.status});
  const length=Number(r.headers.get('Content-Length'));
  if(r.status!==200||r.headers.get('Content-Type')!=='application/octet-stream'||
     !/^attachment;/.test(r.headers.get('Content-Disposition'))||
     !Number.isSafeInteger(length)||length<1||length>52428800)throw Error();
  const blob=await r.blob();
  if(blob.size!==length||signal.aborted)throw Error();
  return blob;
}
async function downloadOriginal(e,button,mid,index){
  const peer=selectedPeer,epoch=generation,family=receiptScope;
  if(!button||!e.isTrusted||!feature('files')||!selected(peer,epoch)||gateLocked()||downloadJob)return;
  const f=currentFile(peer,mid,index);
  if(!f||!/^[a-f0-9]{64}$/.test(f.token))return;
  const play=button.classList.contains('videoPlay');
  const ext=extOf(f.name),video=VIDEO_EXT.has(ext);
  if((play&&!video)||document.hidden)return;
  const saveMovie=button===$('downloadMovie');
  const cached=saveMovie&&movieOriginal(previewKey(peer,mid,f));
  if(saveMovie&&!cached)return;
  if(prepared?.button===button){
    const {file}=prepared;
    forgetPrepared();
    try{await navigator.share({files:[file]})}
    catch(err){
      if(err.name!=='AbortError'&&selected(peer,epoch)&&!gateLocked()&&!document.hidden){
        button.dataset.direct='1';
        showSendError('Save unavailable · tap Download again for a browser download');
      }
    }
    return;
  }
  forgetPrepared();
  const ctl=downloadJob=new AbortController();
  const timer=setTimeout(()=>ctl.abort(),210000);
  const label=button.textContent;
  if(play)openMovie(button,mid,f,ctl);
  else {
    button.disabled=true;
    if(saveMovie)button.textContent='Downloading…';
    else button.setAttribute('aria-busy','true');
  }
  const valid=()=>button.isConnected&&downloadJob===ctl&&selected(peer,epoch)&&family===receiptScope&&!document.hidden&&!gateLocked()&&
    (mid>=0||currentFile(peer,mid,index)?.token===f.token)&&
    (!play||movieLoading(ctl)&&$('movieViewer').open);
  try{
    const blob=saveMovie?cached:await readOriginal(peer,mid,f,ctl.signal);
    if(!valid())return;
    const safe=downloadName(f.name);
    const type=video&&await movieType(blob,ext);
    if(!valid()||ctl.signal.aborted)return;
    if(play){
      showMovie(button,blob,type);
      return;
    }
    if(type&&!button.dataset.direct&&navigator.standalone&&navigator.share&&navigator.canShare){
      const file=new File([blob],safe,{type});
      if(navigator.canShare({files:[file]})){
        offerSave(button,label,file);
        return;
      }
    }
    delete button.dataset.direct;
    saveBlob(blob,safe);
  }catch(err){
    if(valid()){
      const status=err?.status;
      const failure=status===408||status===504?'Download timed out · no file saved':
        status===429?'Download busy · try again later':
        status?'File unavailable · HTTP '+status+' · no file saved':'Download interrupted · no file saved';
      if(play)movieNotice('Не удалось загрузить видео. Закройте и попробуйте ещё раз.');
      else showSendError(ctl.signal.aborted?'Download timed out after 210 s · no file saved':failure);
    }
  }finally{
    if(!play){
      button.disabled=false;button.removeAttribute('aria-busy');
      if(saveMovie&&prepared?.button!==button)button.textContent=label;
    }
    if(play&&movieLoading(ctl)&&document.hidden)forgetMovie();
    clearTimeout(timer);finishDownload(ctl);
  }
}
$('log').addEventListener('click',e=>{
  const share=e.target.closest('.file-share');
  const button=share?share.closest('.file-card')?.querySelector('.document'):e.target.closest('.bound-file,.videoPlay');
  if(!button||!e.isTrusted||button.disabled||!feature('files'))return;
  const mid=Number(button.closest('.incoming-files')?.dataset.row),index=Number(button.dataset.index);
  if(button.classList.contains('document')&&(!share||iosFiles()))openDocument(mid,currentFile(selectedPeer,mid,index),!!share);
  else downloadOriginal(e,button,mid,index);
});
