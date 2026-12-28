function photos(m){
  if(m.dir!=='out'||m.peer!==state.selected||!Array.isArray(m.photos)||!/^[0-9a-f-]{36}$/.test(m.chatId))return [];
  return m.photos.slice(0,20).flatMap((id,i)=>{
    if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))return [];
    return [{idx:i,name:'Photo '+(i+1),src:'/api/photo/'+encodeURIComponent(m.peer)+'/'+m.chatId+'/'+i+'/'+id+(mediaThumb()?'?thumb=1':'')}];
  });
}
// A lazy image can remain undecoded above the reading anchor. Size the
// slot from the verified PNG header (or local dimensions) before src.
function stillStyle({w,h}){
  return '--still-width:'+w+'px;--still-ratio:'+w+'/'+h;
}
function reserveStill(img,size){
  if(img.parentElement.classList.contains('open-photo'))img.parentElement.style.cssText=stillStyle(size);
}
function album(images,size){
  if(!images.length)return '';
  // Leading pairs leave complete rows of three, with no orphan tile.
  const paired=[0,4,2][images.length%3];
  return '<div class="album">'+images.map(({idx,name,src,local,size:ratio=size,video,grant},i)=>{
    const pair=(i<paired?' pair':'')+(grant?' granted':'');
    const index=' data-index="'+idx+'"';
    const img='<img class="photo" '+(video&&ratio?'style="aspect-ratio:'+ratio.w+'/'+ratio.h+'" ':'')+
      (!src||local||localOnly()?'':'src="'+esc(src)+'" ')+'alt="'+esc(name||'')+'" referrerpolicy="no-referrer" loading="lazy">';
    if(video)return '<span class="movieSlot'+pair+'"'+index+'>'+
      '<button type="button" class="videoPlay"'+index+(local?' disabled':'')+' aria-label="Play video '+(idx+1)+'">'+img+
      SVG_('<path fill="currentColor" d="M6 4l14 8-14 8z"/>')+'</button>'+
      '<button type="button" class="movieExpand" hidden aria-label="Enlarge video">'+
      SVG_('<path d="M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6"/>')+'</button></span>';
    return '<button type="button" class="open-photo'+pair+'"'+index+
      (ratio?' style="'+stillStyle(ratio)+'"':'')+
      (local||!src?' disabled':'')+' aria-label="Open photo '+(idx+1)+'">'+img+'</button>';
  }).join('')+'</div>';
}
$('log').addEventListener('error',e=>{
  const img=e.target;
  if(!img.classList?.contains('photo'))return;
  if(img.getAttribute('src')?.endsWith('?thumb=1')){
    img.alt='Открыть фото';
    img.parentElement.classList.add('missing-thumb');
    thumbUnavailable(img.closest('.msg'));
    return;
  }
  img.alt='Photo unavailable · tap to retry';
  const row=img.closest('.incoming-files');
  if(!row||!row.isConnected)return;
  for(const [key,v] of incomingCache)if(v.url===img.src){
    // A well-formed header does not guarantee decodable PNG pixels.
    const file=currentFile(v.peer,v.mid,Number(img.closest('.granted')?.dataset.index));
    if(file&&mediaThumb()&&previewKey(v.peer,v.mid,file)===key)failedThumbs.set(file,{key});
    URL.revokeObjectURL(v.url);delete v.url;delete v.blob;delete v.bytes;
    img.removeAttribute('src');queueIncoming();break;
  }
},true);
