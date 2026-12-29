export { pdfZoom };

// One finger still belongs to native momentum scrolling (and edge Back).
// Magnify the sheets, never the app or its Close button. Preserve the
// content point under the midpoint even as the two fingers move together.
function pdfZoom(scroll,root,signal,changed){
  let zoom=1,pinch,lastTap,touch,settle;
  const listen=(name,fn,passive=false)=>scroll.addEventListener(name,fn,{passive,signal});
  function anchor(x,y){
    const rect=root.getBoundingClientRect();
    return {x:(x-rect.left)/zoom,y:(y-rect.top)/zoom,zoom};
  }
  function apply(at,x,y,scale){
    zoom=Math.max(1,Math.min(5,scale));
    root.style.transform='scale('+zoom+')';
    const rect=root.getBoundingClientRect();
    scroll.scrollLeft+=rect.left+at.x*zoom-x;
    scroll.scrollTop+=rect.top+at.y*zoom-y;
    clearTimeout(settle);
    changed(zoom,true);
    settle=setTimeout(()=>changed(zoom,false),140);
  }
  function toggle(x,y){
    apply(anchor(x,y),x,y,zoom>1?1:2.3);
  }
  function fingers([a,b]){
    return {x:(a.clientX+b.clientX)/2,y:(a.clientY+b.clientY)/2,
      distance:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)};
  }
  listen('touchstart',e=>{
    if(e.touches.length===1){
      touch={x:e.touches[0].clientX,y:e.touches[0].clientY,time:e.timeStamp};
      return;
    }
    touch=lastTap=null;
    if(e.touches.length!==2)return;
    const {x,y,distance}=fingers(e.touches);
    pinch={at:anchor(x,y),distance:Math.max(1,distance)};
    if(e.cancelable)e.preventDefault();
  });
  listen('touchmove',e=>{
    if(!pinch||e.touches.length!==2)return;
    if(e.cancelable)e.preventDefault();
    const {x,y,distance}=fingers(e.touches);
    apply(pinch.at,x,y,pinch.at.zoom*distance/pinch.distance);
  });
  // Native pinch is handled by gesture events on some WebKit versions.
  for(const event of ['gesturestart','gesturechange'])
    listen(event,e=>{if(pinch&&e.cancelable)e.preventDefault()});
  listen('touchcancel',()=>{pinch=touch=lastTap=null},true);
  listen('touchend',e=>{
    pinch=null;
    if(!touch||e.touches.length)return;
    const {x,y,time}=touch,t=e.changedTouches[0];
    touch=null;
    if(!t||e.timeStamp-time>260||Math.hypot(t.clientX-x,t.clientY-y)>10)return;
    if(lastTap&&time-lastTap.time<330&&Math.hypot(lastTap.x-x,lastTap.y-y)<26){
      if(e.cancelable)e.preventDefault();
      lastTap=null;
      toggle(x,y);
    }else lastTap={x,y,time};
  });
  listen('dblclick',e=>{
    if(e.target.closest('.pdf-text span')||e.sourceCapabilities?.firesTouchEvents)return;
    e.preventDefault();
    // The second mousedown can select the canvas or a nearby line even
    // on bare paper. Keep native word selection for actual text above.
    window.getSelection()?.removeAllRanges();
    toggle(e.clientX,e.clientY);
  });
  listen('wheel',e=>{
    if(!e.ctrlKey||!e.cancelable)return;
    e.preventDefault();
    const {clientX:x,clientY:y}=e;
    apply(anchor(x,y),x,y,zoom*Math.exp(-e.deltaY*.01));
  });
  signal.addEventListener('abort',()=>clearTimeout(settle),{once:true});
}
