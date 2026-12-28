// A document is a screen in this chat, never a navigation to the original.
// Take the history step in the tap itself, not after a network round trip.
let reader=null;
const docViewer=$('docViewer'),docContent=$('docContent'),docStatus=$('docStatus');
function currentDocument(d){
  return d&&reader===d&&docViewer.open&&selected(d.peer,d.epoch)&&d.family===receiptScope&&
    !gateLocked()&&(!window.gateVerifiedFamily||window.gateVerifiedFamily===d.family)&&
    currentFile(d.peer,d.mid,d.f.index)?.token===d.f.token;
}
function forgetDocument(){
  const d=reader;
  if(!d)return;
  reader=null;
  d.job?.abort();
  if(docViewer.open)docViewer.close();
  docContent.replaceChildren();
  if(d.url)URL.revokeObjectURL(d.url);
  d.blob=d.text=null;
  $('docName').textContent=docStatus.textContent=$('docPage').textContent='';
  if(selected(d.peer,d.epoch))notePosition();
  if(!gateLocked())queueIncoming();
}
$('docClose').onclick=()=>docViewer.close();
docViewer.onclose=()=>{if(!docViewer.open)forgetDocument()};
function openDocument(mid,f){
  const peer=state.selected;
  if(!f||!readableDocument(f.name)||goingBack||downloadJob||document.hidden||!incomingAllowed()||
     !selected(peer,generation)||docViewer.open)return;
  forgetDocument();
  forgetPrepared();
  const d=reader={peer,mid,f,epoch:generation,family:receiptScope,pdf:extOf(f.name)==='pdf'};
  $('docName').textContent=cleanFilename(f.name);
  $('docControls').hidden=true;
  $('docSave').textContent='Сохранить';
  docContent.className='';
  endMobileEditing();
  notePosition(); // hold the chat even if new messages arrive at the tail
  present(docViewer);
  loadDocument(d,d.pdf?1:0);
}
function documentControls(d){
  $('docRetry').hidden=d.retry==null;
  $('docPrev').hidden=$('docNext').hidden=$('docPage').hidden=!d.page||d.pages===1;
  $('docPrev').disabled=d.page===1;
  $('docNext').disabled=d.page===d.pages;
  $('docPage').textContent=d.page?d.page+' / '+d.pages:'';
  $('docZoom').hidden=!d.page;
  $('docZoom').textContent=docContent.classList.contains('zoom')?'Целиком':'Увеличить';
  $('docSource').hidden=!d.markdown;
  $('docSource').textContent=d.raw?'Разметка':'Исходник';
  $('docControls').hidden=d.retry==null&&!d.page&&!d.markdown;
}
function drawText(d){
  if(d.markdown&&!d.raw){
    docContent.className='md';
    docContent.innerHTML=renderMarkdown(d.text);
  }else{
    docContent.className='source';
    docContent.textContent=d.text;
  }
  $('docScroll').scrollTo(0,0);
}
async function loadDocument(d,page,saving=false){
  if(!currentDocument(d)||d.job||document.hidden)return;
  const ctl=d.job=new AbortController();
  const timer=setTimeout(()=>ctl.abort(),page?30000:210000);
  docStatus.textContent=saving?'Загружаю оригинал…':'Загрузка';
  $('docSave').disabled=$('docControls').inert=true;
  try{
    if(page){
      // Never request or embed a PDF for display. Decode only a bounded PNG
      // returned under the same grant. Keep the last good page on error.
      const draw=()=>readPreview(d.peer,d.mid,d.f,false,ctl.signal,page);
      let result=await draw();
      // Another tab or the last thumbnail can still hold the shared decoder.
      if(result===429){
        await new Promise(done=>setTimeout(done,1200));
        if(!currentDocument(d)||ctl.signal.aborted||!incomingAllowed())throw Error();
        result=await draw();
      }
      if(!currentDocument(d))return;
      if(!result.blob||d.pages&&d.pages!==result.pages)throw Error();
      const img=new Image(),url=URL.createObjectURL(result.blob);
      img.alt='Страница '+page;
      img.src=url;
      try{
        await img.decode();
        if(!currentDocument(d))return;
        if(ctl.signal.aborted)throw Error();
        docContent.classList.add('pdf');
        docContent.replaceChildren(img);
        if(d.url)URL.revokeObjectURL(d.url);
        d.url=url;
        d.page=page;d.pages=result.pages;
        $('docScroll').scrollTo(0,0);
      }finally{if(d.url!==url)URL.revokeObjectURL(url)}
    }else{
      const blob=await readOriginal(d.peer,d.mid,d.f,ctl.signal);
      if(!currentDocument(d))return;
      d.blob=blob;
      if(saving){
        docStatus.textContent='Файл готов. Нажмите «Сохранить» ещё раз.';
        return;
      }
      // Bound both DOM expansion and synchronous parsing on small devices.
      // Keep all original bytes for Save, including unrenderable content.
      const limit=1024*1024;
      const bytes=await blob.slice(0,limit).arrayBuffer();
      if(!currentDocument(d))return;
      const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes,{stream:blob.size>limit});
      if(text.includes('\0'))throw Error();
      d.text=text;
      const lines=text.length<=65536&&text.split(/\r\n?|\n/);
      d.markdown=lines&&lines.length<=2048&&lines.every(line=>line.length<=4096);
      drawText(d);
      if(blob.size>limit){
        docStatus.textContent='Показано начало файла. Сохранить можно целиком.';
        return;
      }
    }
    d.retry=null;
    docStatus.textContent='';
  }catch{
    if(!currentDocument(d))return;
    if(!saving)d.retry=page;
    docStatus.textContent=saving?'Не удалось загрузить оригинал.':'Не удалось открыть. Можно повторить или сохранить оригинал.';
  }finally{
    clearTimeout(timer);
    if(reader===d){
      d.job=null;
      if(!currentDocument(d))forgetDocument();
      else{
        $('docSave').disabled=$('docControls').inert=false;
        documentControls(d);
      }
    }
  }
}
$('docPrev').onclick=()=>loadDocument(reader,reader.page-1);
$('docNext').onclick=()=>loadDocument(reader,reader.page+1);
$('docRetry').onclick=()=>loadDocument(reader,reader.retry);
$('docZoom').onclick=()=>{
  docContent.classList.toggle('zoom');
  documentControls(reader);
};
$('docSource').onclick=()=>{
  reader.raw=!reader.raw;
  drawText(reader);
  documentControls(reader);
};
$('docSave').onclick=async e=>{
  const d=reader;
  if(!e.isTrusted||!currentDocument(d)||d.job||document.hidden)return;
  // PDF originals are opt-in. Do not use an expired activation to save
  // after fetching, nor silently turn a cancelled share into a download.
  if(!d.blob)return loadDocument(d,0,true);
  const name=cleanFilename(d.f.name);
  if(!d.direct&&installedApp()&&document.documentElement.classList.contains('ios')){
    const file=new File([d.blob],name,{type:d.pdf?'application/pdf':'text/plain'});
    try{
      if(!navigator.canShare?.({files:[file]}))throw Error();
      docStatus.textContent='';
      await navigator.share({files:[file]});
    }catch(err){
      if(err.name!=='AbortError'&&currentDocument(d)){
        d.direct=true;
        $('docSave').textContent='Скачать';
        docStatus.textContent='Не удалось поделиться. Скачивание может открыть файл вне чата.';
      }
    }
    return;
  }
  saveBlob(d.blob,name);
};
