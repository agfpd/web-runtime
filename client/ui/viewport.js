// A frame may be delayed while the keyboard is moving. Fit the controls to
// the reported viewport in the event itself; only reading-anchor work waits.
function fitViewport() {
  const vv = window.visualViewport;
  // A native pinch must also restore one-finger panning of the zoomed page.
  document.documentElement.classList.toggle('pageZoom',!!vv&&vv.scale!==1);
  if (vv && (Math.abs(vv.scale - 1) > .01 || vv.height < 100 || !vv.width)) return false;
  const root = document.documentElement;
  const h = Math.round(vv?.height || innerHeight);
  const inset = Math.max(0, root.clientHeight - h);
  const pan = Math.min(inset, Math.max(0, Math.round(vv?.offsetTop || 0)));
  root.style.setProperty('--visible', h + 'px');
  root.style.setProperty('--pan', pan + 'px');
  root.style.setProperty('--covered-b', (inset-pan) + 'px');
  root.classList.toggle('keyboard', inset > 100);
  root.classList.toggle('short', h < 290);
  return true;
}
// During keyboard transitions the reported bounds can keep moving
// between events. Sample only the transition, never predict a keyboard
// height or apply a delayed reset that would fight the native viewport.
let trackUntil=0,lastBounds='',viewportDirty=false;
function viewportTick(){
  viewportFrame=0;
  if(document.hidden||protectedView())return;
  const vv=window.visualViewport;
  const bounds=vv?[vv.width,vv.height,vv.offsetTop,vv.scale,document.documentElement.clientHeight].join(':'):'';
  if(viewportDirty||lastBounds!==bounds){
    lastBounds=bounds;viewportDirty=false;
    if(fitViewport())preserveReading();
  }
  if(performance.now()<trackUntil)viewportFrame=requestAnimationFrame(viewportTick);
  // Reuse the existing viewport settling window for a hardware keyboard
  // with no resize. returned-chat always protects OS resume immediately.
  else composerWrap.classList.remove('awaiting-viewport');
}
function scheduleViewport(event) {
  if (!touchScreen) return;
  const type=event?.type;
  if(type==='resize'||type==='scroll')fitViewport();
  if(type==='focusin'||type==='focusout'||type==='resize')trackUntil=Math.max(trackUntil,performance.now()+550);
  viewportDirty=true;
  if(!viewportFrame)viewportFrame=requestAnimationFrame(viewportTick);
}
if (touchScreen) {
  window.addEventListener('resize', scheduleViewport);
  window.visualViewport?.addEventListener('resize', scheduleViewport);
  window.visualViewport?.addEventListener('scroll', scheduleViewport);
  // WebKit can update visualViewport after visible without a resize.
  // Resample actual bounds; never infer keyboard closure from focus loss.
  function resumeViewport(){
    if(viewportFrame)cancelAnimationFrame(viewportFrame);
    viewportFrame=0;
    if(document.hidden||protectedView())return;
    trackUntil=performance.now()+1200;
    fitViewport();
    scheduleViewport();
  }
  for(const event of ['pageshow','focus','gate-local','gate-resume'])
    window.addEventListener(event,resumeViewport);
  document.addEventListener('visibilitychange',resumeViewport);
  document.addEventListener('focusin', scheduleViewport);
  document.addEventListener('focusout', scheduleViewport);
  scheduleViewport();
}
chatLog.addEventListener('load', e=>{
  const img=e.target;
  if(img.matches('.open-photo > img.photo')&&img.naturalWidth&&!img.parentElement.style.getPropertyValue('--still-width'))
    reserveStill(img,{w:img.naturalWidth,h:img.naturalHeight});
  preserveReading();
},true);
chatEl.addEventListener('dragenter', e => {
  if (!state.selected || !e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  e.preventDefault(); dragDepth++;
  $('dropOverlay').style.display = 'flex';
});
chatEl.addEventListener('dragover', e => { e.preventDefault(); });
chatEl.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('dropOverlay').style.display = 'none';
});
chatEl.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0;
  $('dropOverlay').style.display = 'none';
  if (state.selected && e.dataTransfer) addFiles(e.dataTransfer.files);
});
// under-bar layout: the log's top/bottom padding tracks the REAL bar heights
// (composer grows with the textarea/chips/recording bar).
if (window.ResizeObserver) {
  const alerts=new ResizeObserver(()=>{
    const h=($('notices')?.offsetHeight||0)+($('approvals')?.offsetHeight||0);
    $('sidebar')?.style.setProperty('--alerts-h',h+'px');
  });
  for(const id of ['notices','approvals'])alerts.observe($(id),{box:'border-box'});
  new ResizeObserver(()=>{
    // Revocation can clear the Gate document before this frame.
    const h=$('legend')?.offsetHeight;
    if(h)$('sidebar')?.style.setProperty('--legend-h',h+'px');
  }).observe($('legend'));
  // Rewrap a multiline draft on laptop resize without waiting for a keystroke.
  let draftWidth=0;
  const ro = new ResizeObserver(() => {
    if (!chatEl.clientHeight) return;
    if(!$('chatHeader')||!$('composerWrap'))return;
    const width=phoneLayout.matches?0:$('input').clientWidth;
    if(width && width!==draftWidth && $('input').value)autosize();
    draftWidth=width;
    const h=$('chatHeader').offsetHeight,c=$('composerWrap').offsetHeight;
    chatEl.style.setProperty('--head-h',h+'px');
    chatEl.style.setProperty('--comp-h',c+'px');
    preserveReading();
  });
  ro.observe(chatEl);
  ro.observe($('chatHeader'), {box:'border-box'});
  ro.observe($('composerWrap'), {box:'border-box'});
}
