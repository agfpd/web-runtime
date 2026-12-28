function checkPhotoSize(w,h){
  if(!w||!h)throw Error('Choose a JPEG or PNG photo');
  if(w>8192||h>8192||w*h>16000000)throw Error('Photo too large · up to 16 MP and 8192 px per side');
}
// Header only: reject oversized rasters before the single decode in cleanPhoto.
// The gateway independently validates and re-encodes every image.
async function validatePhoto(file) {
  const bytes=new Uint8Array(await file.arrayBuffer());
  const v=new DataView(bytes.buffer);
  let w=0,h=0;
  if(file.type==='image/png' && bytes.length>=33 && v.getUint32(0)===0x89504e47 &&
     v.getUint32(4)===0x0d0a1a0a && v.getUint32(8)===13 && v.getUint32(12)===0x49484452){
    w=v.getUint32(16);h=v.getUint32(20);
  } else if(file.type==='image/jpeg' && bytes[0]===255 && bytes[1]===216){
    let i=2;
    while(i+9<bytes.length && bytes[i]===255){
      while(bytes[i]===255)i++;
      const marker=bytes[i++];
      if(i+7>bytes.length)break;
      const n=v.getUint16(i);
      if(n<2||i+n>bytes.length)break;
      if([192,193,194].includes(marker)&&n>=8){h=v.getUint16(i+3);w=v.getUint16(i+5);break}
      i+=n;
    }
  }
  checkPhotoSize(w,h);
}
// Original images never enter a request, not even on the document path.
// Identity and transport state belong to the RAM draft, not local storage.
const thumbnails=new WeakMap(), documents=new WeakSet(), jobs=new WeakMap();
const directFamily=crypto.randomUUID?.();
const familyForPhoto=()=>full?directFamily:receiptScope;
const photoSupported=()=>full?state.meta?.photoStage===1:feature('photoStage')&&feature('chunks');
const currentPhoto=(f,j)=>jobs.get(f)===j&&!j.ctrl.signal.aborted&&j.family===familyForPhoto();
// Decode at most one local poster at a time. Failure never converts,
// rejects or sends the original; unsupported codecs retain a video tile.
let posters=Promise.resolve();
function poster(f,j){
  if(!j.video||j.poster||thumbnails.has(f))return;
  j.poster=true;
  const run=async()=>{
    const active=()=>currentPhoto(f,j)&&photoAvailable(j)&&j.peer===state.selected;
    if(!active()){j.poster=false;return}
    const v=document.createElement('video'),c=document.createElement('canvas');
    const url=URL.createObjectURL(f);
    // Keep the decoder attached and inline. iOS can defer detached or
    // invisible media; metadata, seeking and actual pixels race each other.
    v.muted=true;v.playsInline=true;v.preload='auto';
    v.disablePictureInPicture=true;v.disableRemotePlayback=true;
    v.className='draft-decoder';v.inert=true;
    document.body.append(v);
    let stalled,timer;
    try{
      await new Promise((resolve,reject)=>{
        timer=setTimeout(reject,5000);
        j.stopPoster=reject;
        v.onerror=reject;
        v.onloadedmetadata=()=>{
          if(Number.isFinite(v.duration)&&v.duration>0){
            const n=Math.ceil(v.duration);
            j.duration=Math.floor(n/60)+':'+String(n%60).padStart(2,'0');
            v.currentTime=Math.min(.12,v.duration/3);
          }
        };
        v.onloadeddata=v.onseeked=()=>{if(!v.seeking&&v.readyState>=2)resolve()};
        v.src=url;
        // Low power mode can suppress the play promise; never depend on it.
        stalled=setTimeout(()=>{if(active()&&!document.hidden)v.play().catch(()=>{})},700);
      });
      clearTimeout(stalled);
      v.pause();
      // A synchronous draw at loadeddata/seeked can stall WebKit for a
      // second and still return a transparent canvas. A paused decoder may
      // already have presented this frame; don't wait forever for another.
      await new Promise(resolve=>{
        const t=setTimeout(resolve,80);
        v.requestVideoFrameCallback?.(()=>{clearTimeout(t);resolve()});
      });
      if(!v.videoWidth||!v.videoHeight||!active())return;
      const scale=Math.min(1,360/Math.max(v.videoWidth,v.videoHeight));
      c.width=Math.max(1,Math.round(v.videoWidth*scale));c.height=Math.max(1,Math.round(v.videoHeight*scale));
      const g=c.getContext('2d',{willReadFrequently:true});
      // A seeked event can precede presentation in WebKit. Move beyond
      // a black lead-in, never use a transparent backing store as a frame.
      for(let pass=0;;pass++){
        if(!active()||!j.stopPoster)return;
        g.clearRect(0,0,c.width,c.height);
        g.drawImage(v,0,0,c.width,c.height);
        const pixels=g.getImageData(0,0,c.width,c.height).data;
        if(pixels.some((value,i)=>i%4!==3&&value>16))break;
        if(pass===2&&v.duration>.5)v.currentTime=Math.min(.7,v.duration/2);
        if(pass===6){if(!pixels[3])return;break}
        await new Promise(r=>setTimeout(r,50*(pass+1)));
      }
      const thumb=await new Promise(resolve=>c.toBlob(resolve,'image/jpeg',.87));
      if(thumb&&active()){
        photoSizes.set(f,{w:v.videoWidth,h:v.videoHeight,ext:extOf(f.name),video:true});
        thumbnails.set(f,thumb);
        if(state.pendingFiles.includes(f))renderChips();
        if(state.pending.length)attachLocalPhotos();
      }
    }catch{}finally{
      clearTimeout(timer);clearTimeout(stalled);
      j.stopPoster=null;v.onerror=v.onloadedmetadata=v.onloadeddata=v.onseeked=null;
      v.pause();v.removeAttribute('src');v.load();v.remove();URL.revokeObjectURL(url);c.width=c.height=0;
      if(!thumbnails.has(f)){
        j.poster=false;
        if(active()&&state.pendingFiles.includes(f)){
          j.noPreview=true;renderChips();
        }
      }
    }
  };
  posters=posters.then(run,run);
}
function videoName(f){
  return f.name.length<=80&&f.name===f.name.trim()&&!f.name.startsWith('.')&&!/[\p{Cc}\p{Cf}\/\\":]/u.test(f.name);
}
function isDraftVideo(f,b,s){
  if(!/\.(mov|mp4|m4v|webm)$/i.test(f.name))return false;
  return /\.webm$/i.test(f.name)?b[0]===26&&b[1]===69&&b[2]===223&&b[3]===163:
    s.slice(4,8)==='ftyp'&&/^(isom|iso[2-9]|mp4[12]|qt  |avc1|M4V |MSNV|dash)$/.test(s.slice(8,12));
}
function showTransfer(chip,j){
  const label=chip.querySelector('.media-badge');
  if(!label)return;
  const active=j.status==='loading'||j.status==='verifying';
  if(active&&!meterTimer)meterTimer=setTimeout(refreshMeters,1000);
  const age=Math.floor((performance.now()-j.tick)/1000);
  const status=j.status==='paused'?'Пауза':j.status==='verifying'?'Проверка':
    active&&j.retry?'Повтор '+j.retry+'/2':active&&age>=4?'Ждём · '+age+' с':'';
  const text=status||(j.video?'▶ '+(j.duration||'Видео'):'');
  if(label.textContent!==text)label.textContent=text;
}
let meterTimer;
function refreshMeters(){
  meterTimer=0;
  if(pausedTab()||gateLocked()||!$('chips'))return;
  state.pendingFiles.forEach((f,i)=>{
    const j=jobs.get(f),chip=$('chips').children[i];
    if(j&&chip)showTransfer(chip,j);
  });
}
const freshPhoto=(f,j)=>j?.status==='ready'&&currentPhoto(f,j)&&j.peer===state.selected&&j.until>Date.now();
function batchError(files){
  const docs=files.filter(f=>documents.has(f));
  if(files.some(f=>jobs.get(f)?.video&&!videoName(f)))return 'Переименуйте видео: простое имя до 80 символов';
  if(docs.length&&!feature('files'))return 'Documents unavailable';
  if(!full&&docs.some(f=>f.name.length>80||!f.name||f.name!==f.name.trim()||f.name.startsWith('.')||/[\p{Cc}\p{Cf}\/\\":]/u.test(f.name)))return 'Rename the file · plain name up to 80 characters';
  if(files.reduce((n,f)=>n+(jobs.get(f)?.blob?.size||f.size),0)>52428800)return 'Prepared files exceed 50 MiB';
  if(files.some(f=>jobs.get(f)?.status==='invalid'))return 'Не удалось очистить фото. Нужен JPEG или PNG до 16 Мп. Уберите неподдерживаемый файл.';
  return '';
}
function blockedBatch(){
  return !!batchError(state.pendingFiles)||state.pendingFiles.some(f=>!documents.has(f)&&!freshPhoto(f,jobs.get(f)));
}
function photoPaint(f,j){
  if(!currentPhoto(f,j)||!$('chips')||!state.pendingFiles.includes(f))return;
  const chip=$('chips').children[state.pendingFiles.indexOf(f)];
  if(chip&&chip.dataset.photo===j.status&&j.status==='loading'){
    const progress=chip.querySelector('.photo-progress');
    showTransfer(chip,j);
    progress?.style.setProperty('--sent',j.progress+'%');
    progress?.setAttribute('aria-valuenow',j.progress);
    return;
  }
  renderChips();updateSendState();
  showSendError(batchError(state.pendingFiles),true);
  advanceWait();
}
function forgetPhoto(f,j=jobs.get(f)){
  if(!j||jobs.get(f)!==j)return;
  jobs.delete(f);clearTimeout(j.timer);j.stopPoster?.();j.ctrl.abort();
  if(j.headers&&j.family===familyForPhoto()&&!gateLocked()){
    fetch('/api/photo-cancel',{method:'POST',redirect:'error',cache:'no-store',headers:j.headers,
      body:'{}',keepalive:true}).catch(()=>{});
  }
}
async function cleanPhoto(f,source){
  await validatePhoto(f);
  const url=URL.createObjectURL(f),img=new Image(),c=document.createElement('canvas');
  try{
    img.src=url;await img.decode();
    const w=img.naturalWidth,h=img.naturalHeight;
    checkPhotoSize(w,h);
    const scale=Math.min(1,288/Math.max(w,h));
    c.width=Math.max(1,Math.round(w*scale));c.height=Math.max(1,Math.round(h*scale));
    c.getContext('2d').drawImage(img,0,0,c.width,c.height);
    const thumb=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
    photoSizes.set(source,{w,h,ext:f.type==='image/png'?'png':'jpg'});
    if(thumb)thumbnails.set(source,thumb);
    c.width=w;c.height=h;
    c.getContext('2d').drawImage(img,0,0);
    const blob=await new Promise(resolve=>c.toBlob(resolve,f.type,0.94));
    if(!blob?.size||!['image/jpeg','image/png'].includes(blob.type))throw Error();
    return blob;
  }finally{img.removeAttribute('src');URL.revokeObjectURL(url);c.width=c.height=0}
}
function photoAvailable(j){
  return !gateLocked()&&!pausedTab()&&allowed(j.peer)&&j.family===familyForPhoto()&&photoSupported();
}
async function photoRequest(j,chunk,offset){
  const ctl=new AbortController(),abort=()=>ctl.abort();
  j.request=ctl;j.started=true;
  j.ctrl.signal.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(abort,25000);
  try{
    const res=await fetch(chunk?'/api/photo-part':'/api/photo-check',{method:'POST',cache:'no-store',redirect:'error',
      signal:ctl.signal,body:chunk||'{}',headers:chunk?{...j.headers,'Content-Type':'application/octet-stream',
        'X-Upload-Offset':String(offset)}:j.headers});
    if(!chunk)return res.status===200?await res.json():res.status;
    if(res.status===200&&(await res.json()).next===offset+chunk.size)return 200;
    return res.status===200?409:res.status;
  }finally{j.request=null;clearTimeout(timer);j.ctrl.signal.removeEventListener('abort',abort)}
}
// Keep image decoding serial on small devices, uploads at most two-wide.
let decoding=Promise.resolve();
const slots=[Promise.resolve(),Promise.resolve()];
let slot=0;
function queuePhoto(f,peer,blob){
  forgetPhoto(f);
  const j={peer,family:familyForPhoto(),ctrl:new AbortController(),status:'loading',progress:0,blob};
  jobs.set(f,j);
  const run=async()=>{
    if(!currentPhoto(f,j))return;
    try{
      if(!j.blob){
        const b=new Uint8Array(await f.slice(0,16).arrayBuffer()),sig=String.fromCharCode(...b);
        const type=b[0]===255&&b[1]===216?'image/jpeg':sig.startsWith('\x89PNG')?'image/png':'';
        if(!type){
          if(f.type.startsWith('image/')||/\.(jpe?g|png|hei[cf]|avif|webp|gif|tiff?|bmp|dng|svg)$/i.test(f.name)||
             /^(GIF8|RIFF....WEBP|BM|II\*|MM\x00)|^....ftyp(hei.|mif1|avif)/s.test(sig))throw Error();
          if(isDraftVideo(f,b,sig)&&(full?state.meta?.videoStage===1:feature('videoStage')&&feature('files'))){
            j.video=true;j.blob=f;
            if(!videoName(f))throw Error();
            poster(f,j);
          }else{
            if(currentPhoto(f,j)){documents.add(f);j.status='document';photoPaint(f,j);jobs.delete(f)}
            return;
          }
        }else j.blob=await cleanPhoto(f.type===type?f:new File([f],f.name,{type}),f);
      }
      if(!currentPhoto(f,j))return;
      if(j.blob.size>52428800||!photoSupported())throw Error();
      if(state.pendingFiles.includes(f)&&$('chips')){renderChips();updateSendState()}
      transfer(f,j);
    }catch{j.status='invalid';photoPaint(f,j)}
  };
  decoding=decoding.then(run,run);
  return decoding;
}
// The local offset is a progress hint, never authority after interruption.
// Reconcile the same id, including the case where only the reply was lost.
function transfer(f,j){
  if(!currentPhoto(f,j)||j.submitted||j.running)return;
  j.running=true;
  j.status=j.headers?'verifying':'loading';
  photoPaint(f,j);
  const index=slot++%slots.length;
  slots[index]=slots[index].then(async()=>{
    try{await uploadPhoto(f,j)}
    catch{
      if(currentPhoto(f,j))j.status=j.interrupted||!photoAvailable(j)?'paused':'failed';
    }finally{
      j.running=false;
      if(currentPhoto(f,j)){
        photoPaint(f,j);
        if(j.status==='paused'&&photoAvailable(j)&&state.pendingFiles.includes(f))transfer(f,j);
      }
    }
  });
}
async function uploadPhoto(f,j){
  const blob=j.blob;
  j.interrupted=false;
  j.retry=0;
  const live=()=>currentPhoto(f,j)&&!j.interrupted&&photoAvailable(j);
  if(!live())throw Error();
  if(!j.headers){
    const digest=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
    if(!live())throw Error();
    j.id=crypto.randomUUID();
    j.headers={'X-Owner':'1','X-Session-Family':j.family,'X-Iapeer-Peer':j.peer,'X-Chat-ID':j.id,
      'X-Upload-Kind':j.video?'video':'photo','X-Upload-Size':String(blob.size),'Content-Type':'application/json',
      'X-Upload-SHA256':Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')};
  }
  let offset=0,high=0,failures=0,retries=0,verify=!!j.started;
  clearTimeout(j.timer);
  while(offset<blob.size){
    if(!live())throw Error();
    const chunk=verify?null:blob.slice(offset,offset+524288);
    j.tick=performance.now();
    if(j.status==='loading')photoPaint(f,j);
    const start=Date.now(),result=await photoRequest(j,chunk,offset).catch(()=>0);
    if(!live())throw Error();
    if(!chunk&&result===204){
      offset=blob.size;
    }else if(!chunk&&result===410){
      offset=0;
    }else if(!chunk&&typeof result==='object'&&Number.isSafeInteger(result.next)&&
             result.next>0&&result.next<blob.size&&result.next%524288===0){
      offset=result.next;
    }else if(chunk&&result===200){
      offset+=chunk.size;
    }else{
      if(++failures>2||++retries>8||typeof result!=='number'||(result&&result<500&&![408,409].includes(result)))throw Error();
      verify=true;j.retry=failures;
      await new Promise(r=>setTimeout(r,400*failures));
      continue;
    }
    // A lost ACK can still be proved by /photo-check. Replaying the same
    // prefix after expiry or rollback must not replenish the retry budget.
    if(offset>high){high=offset;failures=0;j.retry=0}
    verify=false;
    j.status='loading';j.progress=Math.floor(100*offset/blob.size);
    if(chunk)j.until=start+1800000;
    else if(offset===blob.size&&(!j.until||j.until<=start))j.until=start+30000;
    photoPaint(f,j);
  }
  j.verifiedEpoch=photoEpoch;
  j.status='ready';j.progress=100;
  j.timer=setTimeout(()=>{
    if(!currentPhoto(f,j)||j.submitted)return;
    j.status='expired';photoPaint(f,j);
  },Math.max(0,j.until-Date.now()));
}
let photoEpoch=0;
function checkPhotos(){
  if(!$('chips')||gateLocked()||pausedTab())return;
  for(const f of state.pendingFiles){
    if(documents.has(f))continue;
    const j=jobs.get(f);
    if(!j){queuePhoto(f,state.selected);continue}
    if(!j.submitted&&photoAvailable(j)){
      poster(f,j);
      if(freshPhoto(f,j)&&j.verifiedEpoch===photoEpoch)continue;
      if(['paused','ready','expired'].includes(j.status))transfer(f,j);
    }
  }
  renderChips();updateSendState();
}
function pausePhotos(){
  photoEpoch++;
  for(const f of state.pendingFiles){
    const j=jobs.get(f);
    if(!j||j.submitted)continue;
    if(j.stopPoster){j.stopPoster();j.poster=false}
    if(j.status==='ready'||j.running){
      j.status='paused';j.interrupted=true;j.request?.abort();
    }
  }
  clearTimeout(meterTimer);meterTimer=0;
  if($('chips')){renderChips();updateSendState()}
}
window.addEventListener('gate-suspend',pausePhotos);
window.addEventListener('gate-resume',checkPhotos);
document.addEventListener('visibilitychange',()=>{if(!continuousTab())document.hidden?pausePhotos():checkPhotos()});
window.addEventListener('pageshow',e=>{if(e.persisted)checkPhotos()});
window.addEventListener('pagehide',e=>{
  if(e.persisted)return;
  for(const d of [...drafts.values(),state])for(const f of d.pendingFiles||d.files||[])forgetPhoto(f);
});
async function prepareFiles(files,peer,epoch){
  if(gateLocked()||checking||recording||!selected(peer,epoch)||!files.length)return;
  hideMenu();
  const next=state.pendingFiles.concat(files);
  const error=next.length>20?'Up to 20 files':next.some(f=>!f.size)?'Empty files cannot be sent':
    next.reduce((n,f)=>n+f.size,0)>52428800?'Files exceed 50 MiB total':
    !full&&state.meta?.gateDialog!==1&&$('input').value.trimStart().startsWith('/')?'Commands cannot include attachments':'';
  if(error){showSendError(error,true);return}
  cancelWait('черновик изменён');
  state.pendingFiles=next;
  for(const f of files)queuePhoto(f,peer);
  showSendError('',true);renderChips();updateSendState();
  await decoding;
}
