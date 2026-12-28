// A preview never changes history, focus, subscriptions or the active peer.
// Native Back, another route and Gate can all win before the animation ends.
function cancelEdge(){
  const swipe=edge;
  edge=null;
  if(!swipe?.pane)return;
  swipe.animation?.cancel();
  swipe.pane.style.removeProperty('transform');
  swipe.main.classList.remove('edge-back');
  swipe.list.inert=swipe.wasInert;
}
function commitsBack(dx,dy,width){
  return dx>=Math.max(64,width*.17)&&dx>=2*Math.abs(dy);
}
// Installed Apple clients use only the native history gesture.
if(installedApp()&&!document.documentElement.classList.contains('ios')){
  const reduced=matchMedia('(prefers-reduced-motion:reduce)');
  const ready=()=>level&&!goingBack&&!document.hidden&&!navigationLocked()&&
    (!window.visualViewport||visualViewport.scale===1);
  function preview(swipe,dx){
    if(!swipe.pane){
      const list=$('sidebar'),main=list.parentElement,pane=$('chat');
      Object.assign(swipe,{list,main,pane,wasInert:list.inert});
      list.inert=true;
      main.classList.add('edge-back');
      list.scrollTop=screens[0].side||0;
      $('peers').scrollTop=screens[0].list||0;
    }
    swipe.pane.style.transform='translate3d('+Math.max(0,Math.min(dx,swipe.width))+'px,0,0)';
  }
  function finish(swipe,commit){
    if(swipe!==edge)return;
    cancelEdge();
    if(!commit||!ready()||swipe.screen!==screens[level])return;
    // The OS may also finish a native Back for this gesture. Return to
    // the directory locally, leaving one list slot for that traversal.
    // Reuse it on re-entry instead of accumulating entries.
    if(level===1){
      const owned=history.state?.consolePage===navId&&history.state.level===1;
      restoreScreen(0);
      screens.length=1;
      markScreen(false,owned);
    }else previousScreen();
  }
  window.addEventListener('touchstart',e=>{
    if(edge?.animation)return;
    cancelEdge();
    const t=e.touches[0],screen=screens[level];
    if(!ready()||e.touches.length!==1||t.clientX>22||!e.target.closest||
       screen.dialog?.matches('#viewer,#draftPhoto,#movieViewer')||
       e.target.closest('input,textarea,select,audio,video,pre,[contenteditable],#chips,.album,#viewer,#draftPhoto,#movieViewer'))return;
    edge={x:t.clientX,y:t.clientY,id:t.identifier,screen,width:innerWidth};
  },{passive:true,capture:true});
  window.addEventListener('touchmove',e=>{
    if(!edge||edge.animation)return;
    const t=e.touches[0];
    if(!ready()||!e.cancelable||e.touches.length!==1||t.identifier!==edge.id)return cancelEdge();
    const dx=t.clientX-edge.x,dy=t.clientY-edge.y;
    if(!edge.horizontal){
      if(Math.hypot(dx,dy)<9)return;
      if(dx<2*Math.abs(dy))return cancelEdge();
      edge.horizontal=true;
    }else if(Math.abs(dy)>Math.max(16,Math.abs(dx)))return cancelEdge();
    e.preventDefault();
    if(level===1&&!edge.screen.dialog&&state.selected&&phoneLayout.matches&&!reduced.matches)
      preview(edge,dx);
  },{passive:false,capture:true});
  window.addEventListener('touchend',e=>{
    const swipe=edge,t=e.changedTouches[0];
    if(!swipe||swipe.animation)return;
    if(!swipe.horizontal||!ready()||e.touches.length||t?.identifier!==swipe.id)return cancelEdge();
    if(e.cancelable)e.preventDefault();
    const commit=commitsBack(t.clientX-swipe.x,t.clientY-swipe.y,swipe.width);
    if(!swipe.pane?.animate||reduced.matches)return finish(swipe,commit);
    const transform=commit?'translate3d(100%,0,0)':'none';
    swipe.animation=swipe.pane.animate([{transform:swipe.pane.style.transform},{transform}],
      {duration:150,easing:'ease-out',fill:'forwards'});
    swipe.animation.onfinish=()=>finish(swipe,commit);
  },{passive:false,capture:true});
  for(const event of ['touchcancel','gate-suspend','pagehide','popstate'])
    window.addEventListener(event,cancelEdge,true);
  window.visualViewport?.addEventListener('resize',()=>{if(visualViewport.scale!==1)cancelEdge()});
  window.addEventListener('resize',()=>{if(edge&&innerWidth!==edge.width)cancelEdge()});
  phoneLayout.addEventListener('change',cancelEdge);
  reduced.addEventListener('change',cancelEdge);
  document.addEventListener('visibilitychange',cancelEdge);
}
