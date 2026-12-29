export { pdfRasterSource, pdfSource };

// Lazy, pinned display module. No URL, credentials, filename, annotations,
// embedded files or script actions from a document reach the browser UI.
let pdfLibrary;
function pdfDisplay(){
  if(!pdfLibrary)pdfLibrary=new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.type='module';
    script.integrity='sha256-UirSyDvIoAEOfwzGDQiSt3yNK/LJcC3BIogxHZQnD0I=';
    script.src='/pdf-display.js';
    const timer=setTimeout(()=>finish(false),20000);
    function finish(ok){
      clearTimeout(timer);
      script.onload=script.onerror=null;
      script.remove();
      if(ok&&window.pdfjsLib)resolve(window.pdfjsLib);
      else reject(Error());
    }
    script.onload=()=>finish(true);
    script.onerror=()=>finish(false);
    document.head.append(script);
  }).catch(error=>{pdfLibrary=null;throw error});
  return pdfLibrary;
}

async function pdfSource(blob,signal){
  const aborted=new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  const api=await Promise.race([pdfDisplay(),aborted]);
  signal.throwIfAborted();
  const bytes=await blob.arrayBuffer();
  signal.throwIfAborted();
  // Supply our own same-origin port. No CDN wrapper or fake worker that
  // would try to parse untrusted bytes on the main thread.
  const port=new Worker('/pdf-worker.mjs',{type:'module'});
  let worker;
  let task,closed=false;
  function close(){
    if(closed)return;
    closed=true;
    task?.destroy().catch(()=>{});
    worker?.destroy();
    port.terminate();
  }
  signal.addEventListener('abort',close,{once:true});
  try{
    worker=new api.PDFWorker({port});
    task=api.getDocument({
      data:new Uint8Array(bytes),worker,useWorkerFetch:false,useWasm:false,
      disableWorkerRendering:true,enableXfa:false,maxImageSize:16777216,verbosity:0
    });
    let timer;
    const unavailable=new Promise((_,reject)=>{
      port.onerror=()=>reject(Error());
      timer=setTimeout(()=>reject(Error()),25000);
    });
    const pdf=await Promise.race([task.promise,unavailable,aborted]).finally(()=>clearTimeout(timer));
    if(!pdf.numPages||pdf.numPages>99999)throw Error();
    return {
      count:pdf.numPages,
      async page(number){
        const page=await pdf.getPage(number);
        const view=page.getViewport({scale:1});
        return {
          ratio:view.height/view.width,
          cleanup:()=>page.cleanup(),
          async paint(slot,width,ratio){
            // Keep the backing store bounded independently of CSS zoom.
            const scale=Math.min(width*ratio/view.width,4096/Math.max(view.width,view.height),
              Math.sqrt(3000000/(view.width*view.height)));
            const viewport=page.getViewport({scale});
            const canvas=document.createElement('canvas');
            canvas.width=Math.ceil(viewport.width);
            canvas.height=Math.ceil(viewport.height);
            const render=page.render({canvas,viewport,annotationMode:api.AnnotationMode.DISABLE});
            slot.cancel=()=>render.cancel();
            try{
              await render.promise;
              if(slot.removed)return;
              slot.replace(canvas);
            }finally{
              slot.cancel=null;
              if(!canvas.isConnected)canvas.width=0;
            }
            if(!slot.text)await selectable(slot,width).catch(()=>{});
          }
        };
        async function selectable(slot,width){
          const content=await page.getTextContent();
          if(slot.removed||content.items.length>16000)return;
          const viewport=page.getViewport({scale:width/view.width});
          const layer=document.createElement('div');
          layer.className='pdf-text';
          layer.style.setProperty('--total-scale-factor',viewport.scale);
          const text=new api.TextLayer({container:layer,viewport,textContentSource:content});
          slot.cancel=()=>text.cancel();
          try{
            await text.render();
            if(slot.removed)return;
            slot.text=layer;
            slot.node.append(layer);
          }finally{slot.cancel=null}
        }
      }
    };
  }catch(error){
    close();
    throw error;
  }
}

// Compatibility path for engines without module workers. Same grant,
// same scrolling/zoom surface. Never navigate to a blob or a file URL.
async function pdfRasterSource(read,signal){
  async function fetchPage(number,slot){
    signal.throwIfAborted();
    const ctl=new AbortController(),abort=()=>ctl.abort();
    const timer=setTimeout(abort,30000);
    signal.addEventListener('abort',abort,{once:true});
    if(slot)slot.cancel=abort;
    try{
      let result=await read(number,ctl.signal);
      if(result===429){
        await new Promise(done=>setTimeout(done,900));
        ctl.signal.throwIfAborted();
        result=await read(number,ctl.signal);
      }
      if(!result.blob)throw Error();
      return result;
    }finally{
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      if(slot)slot.cancel=null;
    }
  }
  let first=await fetchPage(1);
  const count=first.pages;
  return {
    count,raster:true,
    async page(number,slot){
      const result=number===1&&first||await fetchPage(number,slot);
      if(number===1)first=null;
      if(count!==result.pages)throw Error();
      return {
        ratio:result.size.h/result.size.w,
        async paint(slot){
          const image=new Image(),url=URL.createObjectURL(result.blob);
          try{
            image.src=url;
            await image.decode();
            if(!slot.removed)slot.replace(image);
          }finally{URL.revokeObjectURL(url)}
        }
      };
    }
  };
}
