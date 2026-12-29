import { pdfZoom } from './pdf-zoom.js';
export { mountPdf };

// The entire document is scrollable from the first paint. Use page one's
// aspect ratio until another crop is known. Keep a small moving window of
// canvases and text nodes, not a decoded bitmap for every page of a report.
async function mountPdf(source,scroll,root,badge,signal){
  const first=await source.page(1);
  signal.throwIfAborted();
  const count=source.count,gap=7,slots=new Map();
  const ratios=new Float64Array(count).fill(first.ratio);
  const tops=new Float64Array(count+1);
  let zoom=1,scaling=false,width,height,frame,fade,active;
  if(!(first.ratio>0&&first.ratio<=100))throw Error();
  root.className='pdf';
  root.style.transform='';
  scroll.scrollTo(0,0);
  function at(y){
    let lo=0,hi=count;
    while(lo+1<hi){
      const mid=(lo+hi)>>>1;
      if(tops[mid]<=y)lo=mid;
      else hi=mid;
    }
    return lo;
  }
  function position(slot){
    slot.node.style.top=tops[slot.index]+'px';
    slot.node.style.height=width*ratios[slot.index]+'px';
  }
  function layout(){
    const y=scroll.scrollTop/zoom,index=at(y);
    const fraction=width?(y-tops[index])/(tops[index+1]-tops[index]):0;
    width=root.clientWidth;
    height=scroll.clientHeight;
    // A PDF can consist of very thin strips. Give each at least a
    // twelfth of a viewport without stretching its contents; the window
    // below must cover every visible strip, not clip at a fixed index.
    for(let i=0;i<count;i++)tops[i+1]=tops[i]+Math.max(width*ratios[i]+gap,height/12);
    root.style.height=tops[count]-gap+'px';
    for(const slot of slots.values())position(slot);
    if(y)scroll.scrollTop=zoom*(tops[index]+fraction*(tops[index+1]-tops[index]));
  }
  function showPage(){
    const index=at((scroll.scrollTop+scroll.clientHeight*.45)/zoom);
    badge.textContent=(index+1)+' / '+count;
    badge.hidden=count===1;
    badge.classList.add('visible');
    clearTimeout(fade);
    fade=setTimeout(()=>badge.classList.remove('visible'),1300);
  }
  function release(slot){
    slot.removed=true;
    slot.cancel?.();
    slot.page?.cleanup?.();
    slot.node.remove();
    if(slot.bitmap)slot.bitmap.width=0;
    slots.delete(slot.index);
  }
  function reserve(index){
    const node=document.createElement('section');
    node.className='pdf-sheet';
    node.dataset.page=index+1;
    node.setAttribute('aria-label','Страница '+(index+1));
    const slot={index,node,replace(bitmap){
      if(slot.bitmap)slot.bitmap.width=0;
      slot.bitmap?.remove();
      slot.bitmap=bitmap;
      bitmap.setAttribute('aria-hidden','true');
      node.prepend(bitmap);
    }};
    slots.set(index,slot);
    position(slot);
    // Preserve selection order even when scrolling backwards.
    root.insertBefore(node,slots.get(index+1)?.node||null);
    return slot;
  }
  function schedule(){
    if(!frame&&!signal.aborted)frame=requestAnimationFrame(update);
  }
  async function paint(slot,density){
    active=slot;
    const i=slot.index;
    try{
      const page=slot.page||await source.page(i+1,slot);
      if(slot.removed){page.cleanup?.();return}
      slot.page=page;
      if(!(page.ratio>0&&page.ratio<=100))throw Error();
      if(ratios[i]!==page.ratio){
        ratios[i]=page.ratio;
        layout();
      }
      await page.paint(slot,width,density);
      slot.density=density;
    }catch{
      if(slot.removed)return;
      slot.failed=true;
      const retry=document.createElement('button');
      retry.textContent='Повторить загрузку страницы';
      retry.onclick=()=>{release(slot);schedule()};
      slot.node.append(retry);
    }finally{
      active=null;
      schedule();
    }
  }
  function update(){
    frame=0;
    if(signal.aborted)return;
    const top=at(scroll.scrollTop/zoom),bottom=at((scroll.scrollTop+scroll.clientHeight)/zoom);
    const start=Math.max(0,top-2),end=Math.min(count-1,bottom+3);
    for(const slot of slots.values())if(slot.index<start||slot.index>end)release(slot);
    // Reserve in reverse order so the following sibling always exists.
    for(let i=end;i>=start;i--)if(!slots.has(i))reserve(i);
    if(active||document.hidden)return;
    const distance=i=>i<top?top-i:i>bottom?i-bottom:0;
    const next=[...slots.values()].sort((a,b)=>distance(a.index)-distance(b.index)||a.index-b.index);
    for(const slot of next){
      if(slot.failed)continue;
      const density=Math.min(5,Math.max(1.5,devicePixelRatio)*zoom);
      if(!slot.bitmap||(!source.raster&&!scaling&&!distance(slot.index)&&slot.density<density*.85)){
        paint(slot,density);
        break;
      }
    }
  }
  layout();
  reserve(0).page=first;
  showPage();
  update();
  const resize=new ResizeObserver(()=>{
    if(signal.aborted)return;
    if(width!==root.clientWidth||height!==scroll.clientHeight){
      if(width!==root.clientWidth)for(const slot of slots.values())release(slot);
      layout();
      showPage();
    }
    schedule();
  });
  resize.observe(scroll);
  scroll.addEventListener('scroll',()=>{showPage();schedule()},{passive:true,signal});
  document.addEventListener('visibilitychange',schedule,{signal});
  pdfZoom(scroll,root,signal,(scale,moving)=>{
    zoom=scale;
    scaling=moving;
    showPage();
    schedule();
  });
  signal.addEventListener('abort',()=>{
    cancelAnimationFrame(frame);
    clearTimeout(fade);
    resize.disconnect();
    for(const slot of slots.values())release(slot);
    root.style.removeProperty('height');
    root.style.removeProperty('transform');
    badge.hidden=true;
    badge.classList.remove('visible');
  },{once:true});
}
