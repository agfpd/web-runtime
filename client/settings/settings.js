function placeSpinner(){
  const spinner=$('refreshSpinner');
  if(!spinner)return;
  if(document.body.dataset.access&&phoneLayout.matches&&!document.body.classList.contains('chatting'))$('filterWrap')?.append(spinner);
  else document.body.prepend(spinner);
}
function showLegend(on){
  $('legend').hidden=!phoneLayout.matches&&!on;
  $('statusKey').setAttribute('aria-expanded',String(on));
}
$('statusKey').onclick=()=>showLegend($('legend').hidden);
document.addEventListener('pointerdown',e=>{
  if(!phoneLayout.matches&&!e.target.closest('#legend,#statusKey'))showLegend(false);
});
document.addEventListener('keydown',e=>{
  if(!phoneLayout.matches&&e.key==='Escape'&&!$('legend').hidden){
    showLegend(false);$('statusKey').focus();
  }
});
window.addEventListener('gate-suspend',()=>showLegend(false));
function placeSettings(){
  $('statusKey').hidden=phoneLayout.matches;
  showLegend(false);
  const header=document.querySelector('header.bar'),row=$('searchRow');
  if(!header||!row||!$('settingsOpen'))return;
  if(phoneLayout.matches){
    $('directoryRow').append(header,$('legend'));
    row.append($('settingsOpen'));
  }else{
    $('directoryRow').append(header);
    $('directoryRow').append($('legend'));
    header.append($('settingsOpen'));
  }
  placeSpinner();
}
placeSettings();
phoneLayout.addEventListener('change',placeSettings);
document.documentElement.classList.toggle('ios',/iPhone|iPad|iPod/.test(navigator.userAgent)||
  navigator.standalone===true||navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
document.querySelector('#filterWrap .ficon').innerHTML = ICON_SEARCH;
$('peerWarn').addEventListener('click', e => { e.stopPropagation(); $('warnList').classList.toggle('open'); });
$('fleetDetails').ontoggle=renderRuntimeRows;
window.addEventListener('gate-suspend',()=>{$('healthDialog')?.close();$('settings')?.close();applyMode(null);resetPanel();clearPreviews()});
$('settingsOpen').onclick=()=>present($('settings'));
$('settingsClose').onclick=()=>$('settings').close();
// Explicit, local-only viewport probe. No chat, identity, storage or telemetry.
let guideTimer;
function closeGuide(){
  clearTimeout(guideTimer);
  $('edgeGuide')?.close();
}
$('edgeCheck').onclick=e=>{
  if(!e.isTrusted||gateLocked()||document.hidden||!$('settings').open)return;
  const guide=$('edgeGuide');
  present(guide);
  const safe=parseFloat(getComputedStyle(guide).paddingTop)-40;
  const app=navigator.standalone||matchMedia('(display-mode: standalone)').matches;
  $('edgeMetrics').textContent=(app?'Standalone':'Browser')+' · safe-top '+safe+' px\n'+
    'Window '+innerWidth+' × '+innerHeight+' · View '+Math.round(visualViewport?.width||innerWidth)+' × '+
    Math.round(visualViewport?.height||innerHeight)+'\n8 s';
  clearTimeout(guideTimer);
  guideTimer=setTimeout(closeGuide,8000);
};
$('edgeClose').onclick=closeGuide;
window.addEventListener('gate-suspend',closeGuide,true);
window.addEventListener('pagehide',closeGuide);
document.addEventListener('visibilitychange',()=>{if(pausedTab())closeGuide()});
$('filter').addEventListener('input', e => { state.filter = e.target.value; $('peers').scrollTop=0; renderPeers(); });
