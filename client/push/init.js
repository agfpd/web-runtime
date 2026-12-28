function initPush(){
  if(full?!pushSupported:state.meta.gatePush!==true)return;
  $('pushBtn').hidden=false;
  pushStatus('Reply notifications');
  if(!full&&peerPushCapable())refreshDevice();
  if(full)readPush(true).finally(()=>refreshDevice());
  else if(pushSupported&&navigator.serviceWorker.getRegistration){
    // Upgrade in place even when the settings panel isn't opened.
    navigator.serviceWorker.getRegistration('/').then(reg=>{
      if(reg?.active?.scriptURL===new URL('/gate-sw.js',location.origin).href)return reg.update();
    }).catch(()=>{});
  }
}
$('pushBtn').onclick=e=>{
  if(!e.isTrusted || $('pushDialog').open)return;
  $('pushDescription').textContent=full?'Replies, notices and approvals on this device.':
    'Replies only. Signing out stops new notifications.';
  present($('pushDialog'));
  readPush();
};
$('pushEnable').onclick=e=>changePush(e,true);
$('pushDisable').onclick=e=>changePush(e,false);
$('pushClose').onclick=()=>$('pushDialog').close();
function cancelPush(){
  pushEpoch++;
  pushInfo=null;
  if($('pushDialog')?.open)$('pushDialog').close();
  if(peerPush.open)peerPush.close();
}
window.addEventListener('gate-suspend',cancelPush);
window.addEventListener('pagehide',cancelPush);
$('lab-logout').addEventListener('click',cancelPush,true);
