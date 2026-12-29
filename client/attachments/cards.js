import { album } from './album.js';
import { isStagedVideo, photoSizeOf } from './staging.js';
import { feature, full } from '../connection/profile.js';
import { esc } from '../dialog/markdown.mjs';
import { selectedPeer } from '../navigation/select.js';
import { AUDIO_EXT, ICON_FILE, IMAGE_EXT, SVG_, VIDEO_EXT } from '../ui/icons.js';
export { boundFiles, documentAttachment, extOf, fileDetails, fileLabel, fileMode, fileSizeText, grantedFiles, inboundFilesHtml, mediaHint, pendingMedia, readableDocument, retainInboundFiles, unavailableFile };

function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function documentAttachment(f) {
  const ext=extOf(f.name);
  return !IMAGE_EXT.has(ext)&&!VIDEO_EXT.has(ext)&&!AUDIO_EXT.has(ext);
}

function renderAttachment(m, idx, images, preview=false, fallback=false) {
  const path = (m.attachments || [])[idx];
  const name = (m.attachmentNames || [])[idx] || String(path).split('/').pop() || 'file';
  const src = '/api/file/' + m.id + '/' + idx;
  const dl = src + '?download=1';
  const start = '<span class="att"'+(fallback?' hidden':'')+' data-index="'+idx+'">';
  // Keep WebKit in this document: an ordinary link can stall live SSE.
  const download = preview?'<a class="dl">⬇</a></span></span>':'<a class="dl" download href="'+dl+'" title="download">⬇</a></span></span>';
  const ext = extOf(name) || extOf(String(path));
  if (!preview&&!fallback&&m.dir!=='in'&&IMAGE_EXT.has(ext)) {
    images.push({src,name,idx});
    return '';
  }
  if (AUDIO_EXT.has(ext)) {
    return start+'<audio controls preload="none"'+(preview?' inert':' src="'+src+'"')+'></audio>' +
      '<span class="att-card"><span class="fname">' + esc(name) + '</span>' + download;
  }
  if (VIDEO_EXT.has(ext)) {
    return start+'<video controls playsinline preload="none"'+(preview?' inert':' src="'+src+'"')+'></video>' +
      '<span class="att-card"><span class="fname">' + esc(name) + '</span>' + download;
  }
  return start+'<span class="att-card">' + ICON_FILE + '<span class="fname">' + esc(name) + '</span>' +
    download;
}

// Pending media have no server handles. Share layout, not authority.
function pendingMedia(p,images){
  let cards='';
  for(const [idx,f] of (p.originalFiles||[]).entries()){
    const size=photoSizeOf(f);
    const video=size?.video||isStagedVideo(f);
    if(size||video){
      images.push({idx,name:(video?'Video ':'Photo ')+(idx+1),local:true,video,size});continue;
    }
    const name=f.name;
    if(full&&(IMAGE_EXT.has(extOf(name))||AUDIO_EXT.has(extOf(name))))
      cards+=renderAttachment({attachments:[name],attachmentNames:[name],dir:'out'},0,images,true);
    else cards+=fileCard(name,null,f.size);
  }
  return cards;
}
function fileMode(){return !full && feature('files')}
function grantedFiles(m){
  if(!feature('files')||!Number.isSafeInteger(m.id)||m.peer!==selectedPeer||!Array.isArray(m.files)||m.photos?.length)return [];
  return m.files.slice(0,20).filter(f=>Number.isInteger(f?.index)&&f.index>=0&&f.index<20&&
    typeof f.name==='string'&&/^[a-f0-9]{64}$/.test(f.token));
}
// A turn patch must leave the observer's loaded tiles, measured file sizes
// and pressed buttons alone until the attachment grant itself changes.
// A render key is local to this document, never a capability or URL.
const inboundFileSets=new WeakMap();
let inboundFileSerial=0;
function inboundFilesHtml(s,peer){
  if(!Number.isSafeInteger(s.fileRef)||s.fileRef>=0)return '';
  const source={peer,id:s.fileRef,files:s.files};
  const files=grantedFiles(source);
  if(!files.length)return '';
  let saved=inboundFileSets.get(s.files);
  if(!saved||saved.grants.length!==files.length||files.some(({index,name,token},i)=>{
    const old=saved.grants[i];
    return index!==old.index||name!==old.name||token!==old.token;
  })){
    saved={key:++inboundFileSerial,grants:files.map(({index,name,token})=>({index,name,token}))};
    inboundFileSets.set(s.files,saved);
  }
  const images=[],cards=boundFiles(source,files,images);
  return '<div class="incoming-files iap-files'+(images.length?' with-album':'')+
    '" data-row="'+s.fileRef+'" data-file-set="'+saved.key+'">'+
    album(images)+cards+'<span class="mmeta"></span></div>';
}
function retainInboundFiles(node,next){
  return !!node.dataset.fileSet&&node.dataset.fileSet===next.dataset.fileSet&&node.dataset.row===next.dataset.row;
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
