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
function fileMode(){return !full && feature('files')}
function grantedFiles(m){
  if(!feature('files')||!Number.isSafeInteger(m.id)||m.peer!==state.selected||!Array.isArray(m.files)||m.photos?.length)return [];
  return m.files.slice(0,20).filter(f=>Number.isInteger(f?.index)&&f.index>=0&&f.index<20&&
    typeof f.name==='string'&&/^[a-f0-9]{64}$/.test(f.token));
}
function mediaHint(f){
  const ext=extOf(f.name);
  return VIDEO_EXT.has(ext)||!!window.IntersectionObserver&&['jpg','jpeg','png'].includes(ext);
}
function readableDocument(name){
  return ['txt','md','markdown','pdf'].includes(extOf(name));
}
function fileSizeText(bytes){
  if(!Number.isSafeInteger(bytes)||bytes<1)return '';
  if(bytes<1024)return bytes+' B';
  const mb=bytes>=1048576;
  return Number((bytes/(mb?1048576:1024)).toFixed(1))+(mb?' MB':' KB');
}
function fileLabel(name){
  return String(name).split(/[\\/]/).pop().replace(/[\p{Cc}\p{Cf}]/gu,'_')||'attachment';
}
// Keep the extension and, where space allows, the distinguishing date or
// revision. The text and accessible name always contain the full basename.
function fileDetails(name,bytes,status=''){
  const ext=extOf(name),suffix=ext?name.slice(name.lastIndexOf('.')):'';
  const stem=name.slice(0,name.length-suffix.length);
  const tail=stem.length>15&&ext.length<=5&&stem.match(/(?:\d{2,4}[-_.]\d{2}[-_.]\d{2,4}|\d{1,8}|[\p{L}\p{N}]{4})$/u)?.[0]||'';
  const type=/^[a-z0-9]{1,5}$/.test(ext)?ext.toUpperCase():ext==='markdown'?'MD':'File';
  const meta=status||type+'<span class="file-size csize">'+fileSizeText(bytes)+'</span>';
  return '<span class="file-icon" aria-hidden="true">'+ICON_FILE+'</span>'+
    '<span class="file-details"><span class="file-name cname"><bdi><span>'+esc(stem.slice(0,stem.length-tail.length))+
    '</span>'+esc(tail)+'</bdi><span>'+esc(suffix)+'</span></span>'+
    '<span class="file-meta">'+meta+'</span></span>';
}
// A historical reference without a grant is information, not a button.
function unavailableFile(filename,pending){
  const name=fileLabel(filename);
  const status=pending?'Проверяем файл…':'Файл недоступен';
  return '<span class="file-card file-unavailable" title="'+esc(name)+'">'+fileDetails(name,null,status)+'</span>';
}
const FILE_SHARE=SVG_('<path d="M8 9H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-9a2 2 0 0 0-2-2h-2M12 15V2m-4 4 4-4 4 4"/>');
const FILE_DOWNLOAD=SVG_('<path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4M12 3v12m-5-5 5 5 5-5"/>');
// Stable markup, independent of the transient preview cache. Let the
// observer fill a slot in place so turn updates never restart playback.
function boundFiles(m,files,images){
  function render(f,i){
    const media=f&&mediaHint(f);
    if(media){
      const video=VIDEO_EXT.has(extOf(f.name));
      images.push({idx:i,video,grant:true});
      if(video)return '';
    }
    // Preserve standalone media controls and older unbound attachments.
    if(full&&m.attachments?.[i]&&(!f||!documentAttachment(f)))
      return renderAttachment(m,i,images,false,media);
    return f?fileCard(f.name,(media?' hidden':'')+' data-mid="'+m.id+'" data-index="'+i+'"'):'';
  }
  // Some grants have no legacy attachment slot, including in full mode.
  const legacy=full&&m.attachments?.length?m.attachments:[];
  return legacy.map((_,i)=>render(files.find(f=>f.index===i),i)).join('')+
    files.filter(f=>f.index>=legacy.length).map(f=>render(f,f.index)).join('');
}
function fileCard(filename,attrs,bytes){
  const name=fileLabel(filename),details=fileDetails(name,bytes),title=' title="'+esc(name)+'"';
  if(!attrs)return '<button class="bound-file" disabled'+title+'>'+details+'</button>';
  if(!readableDocument(name))
    return '<button class="bound-file"'+attrs+title+' aria-label="Download '+esc(name)+'">'+details+FILE_DOWNLOAD+'</button>';
  return '<div class="file-card">'+
    '<button class="bound-file document"'+attrs+title+' aria-label="Открыть '+esc(name)+'">'+details+'</button>'+
    '<button class="file-share" title="Share / Save" aria-label="Share / Save '+esc(name)+'">'+FILE_SHARE+'</button></div>';
}
function originalPath(peer,mid,f){
  return '/api/owner-file/'+encodeURIComponent(peer)+'/'+mid+'/'+f.index+'/'+f.token;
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
  const peer=state.selected,epoch=generation,family=receiptScope;
  if(!button||!e.isTrusted||!feature('files')||!selected(peer,epoch)||gateLocked()||downloadJob)return;
  const m=state.messages.find(x=>x.peer===peer&&x.id===mid);
  const f=m?.files?.find(x=>x.index===index);
  if(!f||!/^[a-f0-9]{64}$/.test(f.token))return;
  const play=button.classList.contains('videoPlay');
  const ext=extOf(f.name),video=VIDEO_EXT.has(ext);
  if((play&&!video)||document.hidden)return;
  const saveMovie=button===$('downloadMovie');
  if(saveMovie&&(!movie?.blob||movie.key!==previewKey(peer,mid,f)||!$('movieViewer').open))return;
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
    (!play||movie?.ctl===ctl&&$('movieViewer').open);
  try{
    const blob=saveMovie?movie.blob:await readOriginal(peer,mid,f,ctl.signal);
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
    if(play&&movie?.ctl===ctl&&document.hidden)forgetMovie();
    clearTimeout(timer);if(downloadJob===ctl)downloadJob=null;
  }
}
$('log').addEventListener('click',e=>{
  const share=e.target.closest('.file-share');
  const button=share?share.closest('.file-card')?.querySelector('.document'):e.target.closest('.bound-file,.videoPlay');
  if(!button||!e.isTrusted||button.disabled||!feature('files'))return;
  const mid=Number(button.closest('.msg').dataset.row),index=Number(button.dataset.index);
  if(button.classList.contains('document')&&(!share||iosFiles()))openDocument(mid,currentFile(state.selected,mid,index),!!share);
  else downloadOriginal(e,button,mid,index);
});
