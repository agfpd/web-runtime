import { extOf, fileLabel, readableDocument } from './cards.js';
import { cleanFilename, downloadBusy, forgetPrepared, readOriginal, saveBlob } from './download.js';
import { currentFile, incomingAllowed, queueIncoming, readPreview } from './incoming.js';
import { mountPdf } from './pdf-scroll.js';
import { pdfRasterSource, pdfSource } from './pdf.js';
import { generation, selected } from '../composer/visit.js';
import { gateLocked } from '../connection/gate.js';
import { renderMarkdown } from '../dialog/markdown.mjs';
import { notePosition } from '../history/position.js';
import { endMobileEditing, goingBack, present } from '../navigation/screens.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { $, installedApp } from '../ui/dom.js';
export { docViewer, forgetDocument, iosFiles, isDocumentOpen, openDocument };

// A document is a screen in this chat, never a navigation to the original.
// Take the history step in the tap itself, not after a network round trip.
let reader=null;
function isDocumentOpen(){return !!reader}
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
  d.view?.abort();
  if(docViewer.open)docViewer.close();
  docContent.replaceChildren();
  d.blob=d.text=null;
  $('docName').textContent=docStatus.textContent=$('docPage').textContent='';
  if(selected(d.peer,d.epoch))notePosition();
  if(!gateLocked())queueIncoming();
}
$('docClose').onclick=()=>docViewer.close();
docViewer.onclose=()=>{if(!docViewer.open)forgetDocument()};
function openDocument(mid,f,share=false){
  const peer=selectedPeer;
  if(!f||!readableDocument(f.name)||goingBack||downloadBusy()||document.hidden||!incomingAllowed()||
     !selected(peer,generation)||docViewer.open)return;
  forgetDocument();
  forgetPrepared();
  const d=reader={peer,mid,f,epoch:generation,family:receiptScope,pdf:extOf(f.name)==='pdf'};
  $('docName').textContent=fileLabel(f.name);
  $('docControls').hidden=true;
  $('docSave').textContent=share?'Поделиться':'Сохранить';
  docContent.className='';
  endMobileEditing();
  notePosition(); // hold the chat even if new messages arrive at the tail
  present(docViewer);
  loadDocument(d,share);
}
function documentControls(d){
  $('docRetry').hidden=!d.retry;
  $('docSource').hidden=!d.markdown;
  $('docSource').textContent=d.raw?'Разметка':'Исходник';
  $('docControls').hidden=!d.retry&&!d.markdown;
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
async function displayPdf(d){
  const signal=(d.view=new AbortController()).signal;
  let source;
  try{
    source=await pdfSource(d.blob,signal);
  }catch{
    if(!currentDocument(d)||signal.aborted)throw Error();
    source=await pdfRasterSource((number,pageSignal)=>{
      if(!currentDocument(d)||!incomingAllowed())throw Error();
      return readPreview(d.peer,d.mid,d.f,false,pageSignal,number);
    },signal);
  }
  if(!currentDocument(d))throw Error();
  await mountPdf(source,$('docScroll'),docContent,$('docPage'),signal);
}
async function loadDocument(d,share=false){
  if(!currentDocument(d)||d.job||document.hidden)return;
  const ctl=d.job=new AbortController();
  const timer=setTimeout(()=>ctl.abort(),210000);
  docStatus.textContent='Загрузка';
  $('docSave').disabled=$('docControls').inert=true;
  d.retry=false;
  try{
    // One explicit tap authorizes one original, shared by reader and Save.
    // The protected resource URL is never a navigation or a PDF.js input.
    const blob=d.blob||await readOriginal(d.peer,d.mid,d.f,ctl.signal);
    if(!currentDocument(d))return;
    d.blob=blob;
    $('docSave').disabled=false;
    docStatus.textContent=share?'Файл готов. Нажмите «Поделиться».':'';
    if(d.pdf){
      if(!share)docStatus.textContent='Открываю PDF…';
      await displayPdf(d);
      if(currentDocument(d)&&docStatus.textContent==='Открываю PDF…')docStatus.textContent='';
      return;
    }
    // Bound both DOM expansion and synchronous parsing on small devices.
    const limit=1024*1024;
    const bytes=await blob.slice(0,limit).arrayBuffer();
    if(!currentDocument(d))return;
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes,{stream:blob.size>limit});
    if(text.includes('\0'))throw Error();
    d.text=text;
    const lines=text.length<=65536&&text.split(/\r\n?|\n/);
    d.markdown=lines&&lines.length<=2048&&lines.every(line=>line.length<=4096);
    drawText(d);
    if(blob.size>limit)docStatus.textContent='Показано начало файла. Сохранить можно целиком.';
  }catch{
    if(!currentDocument(d))return;
    d.view?.abort();
    d.retry=true;
    docStatus.textContent=d.blob?'Не удалось открыть. Можно повторить или сохранить оригинал.':'Не удалось загрузить файл.';
  }finally{
    clearTimeout(timer);
    if(reader===d){
      d.job=null;
      if(!currentDocument(d))forgetDocument();
      else{
        $('docControls').inert=false;
        documentControls(d);
      }
    }
  }
}
$('docRetry').onclick=()=>loadDocument(reader);
$('docSource').onclick=()=>{
  reader.raw=!reader.raw;
  drawText(reader);
  documentControls(reader);
};
$('docSave').onclick=async e=>{
  const d=reader;
  if(!e.isTrusted||!currentDocument(d)||!d.blob||document.hidden)return;
  const name=cleanFilename(d.f.name);
  if(!d.direct&&iosFiles()){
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
function iosFiles(){return installedApp()&&document.documentElement.classList.contains('ios')}
