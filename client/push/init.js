import { full, meta } from '../connection/profile.js';
import { present } from '../navigation/screens.js';
import { changePush, forgetPushDevice, readPush } from './device.js';
import { closePeerPush, peerPushCapable, refreshDevice } from './presence.js';
import { pushStatus, pushSupported } from './subscribe.js';
import { $ } from '../ui/dom.js';
export { initPush };

function initPush(){
  if(full?!pushSupported:meta.gatePush!==true)return;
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
$('pushReconnect').onclick=$('pushBtn').onclick=e=>{
  if(!e.isTrusted || $('pushDialog').open)return;
  $('pushDescription').textContent=full?'Replies, notices and approvals on this device.':
    'Только ответы на этом устройстве. После выхода подключите уведомления заново.';
  present($('pushDialog'));
  readPush();
};
$('pushEnable').onclick=e=>changePush(e,true);
$('pushDisable').onclick=e=>changePush(e,false);
$('pushClose').onclick=()=>$('pushDialog').close();
function cancelPush(){
  forgetPushDevice();
  if($('pushDialog')?.open)$('pushDialog').close();
  closePeerPush();
}
window.addEventListener('gate-suspend',cancelPush);
window.addEventListener('pagehide',cancelPush);
$('lab-logout').addEventListener('click',cancelPush,true);
