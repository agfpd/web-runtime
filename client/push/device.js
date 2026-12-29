import { full } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { pushChanged, rememberPushChoice } from './presence.js';
import { endpointHash, localEndpoint, previewCapable, pushPost, pushStatus, pushSupported, subscriptionData, subscriptionPath } from './subscribe.js';
import { $, installedApp } from '../ui/dom.js';
export { changePush, forgetPushDevice, readPush };

// A registration belongs to this origin. Gate enrollment also belongs to the
// authenticated family. Never turn a browser permission into server consent.
let pushEpoch = 0, pushBusy = false, pushInfo = null;
// Check the *active* worker, not the file that register() just downloaded.
function workerReady(reg){
  const worker=reg?.active;
  if(!worker || (worker.state && worker.state!=='activated'))return Promise.resolve(false);
  return new Promise(resolve=>{
    const channel=new MessageChannel();
    const done=ok=>{
      clearTimeout(timer);
      channel.port1.close();
      resolve(ok && worker===reg.active);
    };
    const timer=setTimeout(()=>done(false),1200);
    channel.port1.onmessage=e=>done(e.data?.version===3);
    try{worker.postMessage({type:'gate-worker-version'},[channel.port2])}
    catch{done(false)}
  });
}
function previewControls(body){
  if(!previewCapable() || !body.enabled || typeof body.preview!=='boolean' ||
     !/^[a-f0-9]{32}$/.test(body.subscriptionId) || !/^[a-f0-9]{64}$/.test(body.endpointHash))return;
  const box=$('pushPreview');
  $('previewOptions').hidden=false;
  $('previewRevoke').hidden=!body.preview;
  $('previewStatus').textContent=body.preview?'Permission saved · device not verified':'Preview off';
}
async function changePreview(e){
  const box=$('pushPreview'), info=pushInfo;
  const revoke=e.currentTarget===$('previewRevoke');
  const enable=!revoke && box.checked;
  const old=info?.settings;
  box.checked=old?.preview===true && $('previewRevoke').hidden;
  if(!e.isTrusted || pushBusy || !previewCapable() || !old || old.preview===enable ||
     !$('pushDialog').open || e.currentTarget.disabled || e.currentTarget.hidden || document.hidden || document.body.style.visibility==='hidden')return;
  pushBusy=true;
  box.disabled=true;
  $('pushDisable').disabled=true;
  const epoch=++pushEpoch;
  const current=()=>epoch===pushEpoch && !!$('pushPreview');
  $('previewRevoke').disabled=true;
  $('previewStatus').textContent='Saving…';
  let sent=false;
  try{
    const data={subscriptionId:old.subscriptionId,preview:enable};
    if(enable){
      const hash=await localEndpoint(info.reg);
      if(!hash || hash!==old.endpointHash || !await workerReady(info.reg))throw Error();
      if(!current() || !$('pushDialog').open || document.hidden || Notification.permission!=='granted')throw Error();
      data.endpointHash=hash;
      data.worker=3;
    }
    sent=true;
    if(!await pushPost('preview',data))throw Error();
    pushChanged();
    if(!current())return;
    pushBusy=false;
    await readPush();
  }catch{
    if(current()){
      box.indeterminate=sent;
      $('previewStatus').textContent=sent?'Change not confirmed · reopen to check':'Device or worker changed · reopen to check';
    }
  }finally{
    pushBusy=false;
    if($('pushDisable'))$('pushDisable').disabled=false;
  }
}
$('previewRevoke').addEventListener('click',changePreview);
$('pushPreview').addEventListener('click',changePreview);

async function readPush(resync=false){
  if(pushBusy)return;
  const epoch=++pushEpoch;
  pushInfo=null;
  $('previewOptions').hidden=true;
  $('previewRevoke').hidden=true;
  $('previewRevoke').disabled=false;
  $('pushPreview').indeterminate=false;
  $('pushPreview').checked=false;
  $('pushPreview').disabled=true;
  pushStatus('Checking notifications…');
  const current=()=>epoch===pushEpoch && !!$('pushBtn');
  let timeout;
  try{
    const {status,body}=await fetchJson(subscriptionPath('key'),{cache:'no-store',redirect:'error'});
    if(!current())return;
    if(status!==200 || typeof body?.key!=='string' || !body.key ||
       (!full && typeof body.enabled!=='boolean'))throw Error();
    const serverOn=!full && body.enabled;
    pushInfo={serverOn,settings:body};
    previewControls(body);
    if(!full && body.ready!==true){
      pushStatus('Reply channel unavailable',false,false,serverOn);return;
    }
    if(!full && !installedApp()){
      pushStatus('Open this app from your Home Screen to enable notifications.',false,false,serverOn);return;
    }
    if(!pushSupported || !isSecureContext || top!==window){
      pushStatus('Notifications unavailable in this browser',false,false,serverOn);return;
    }
    const registration=full ? navigator.serviceWorker.register('/sw.js')
                            : navigator.serviceWorker.register('/gate-sw.js',{scope:'/',updateViaCache:'none'});
    const reg=await Promise.race([registration.then(()=>navigator.serviceWorker.ready),
      new Promise((_,reject)=>{timeout=setTimeout(reject,12000)})]);
    if(!current())return;
    const sub=await reg.pushManager.getSubscription();
    if(!current())return;
    pushInfo={reg,sub,key:body.key,serverOn,settings:body};
    const permission=Notification.permission;
    if(permission==='denied'){
      pushStatus('Notifications blocked in device settings',false,false,serverOn||!!sub);return;
    }
    if(full && resync && sub && permission==='granted'){
      // Maintain an existing legacy subscription, but never recreate a disabled one.
      if(!await pushPost('enable',subscriptionData(sub)))throw Error();
      if(!current())return;
    }
    const granted=!!sub&&permission==='granted';
    const verify=serverOn && granted && /^[a-f0-9]{64}$/.test(body.endpointHash);
    const matches=!verify || await endpointHash(sub)===body.endpointHash;
    if(!current())return;
    const on=granted && (full||serverOn&&matches);
    const reconnect=!full && !on && (serverOn||granted);
    pushStatus(on?'Notifications on':reconnect?'Уведомления не подключены':'Notifications off',on,!on,on||serverOn||!!sub);
    if(reconnect&&granted)$('previewOptions').hidden=true;
    if(on)$('pushReconnect').hidden=true;
    if(on && !$('previewOptions').hidden){
      const active=await workerReady(reg);
      if(!current())return;
      $('pushPreview').disabled=!active;
      $('pushPreview').checked=active && body.preview;
      $('previewRevoke').hidden=active || !body.preview;
      $('previewStatus').textContent=active?(body.preview?'Preview on':'Preview off'):
        (body.preview?'Permission saved · ':'')+'Updating notifications · reopen to check';
    }
  }catch{
    if(current())pushStatus('Notifications unavailable · reopen to check',false,false,!!pushInfo?.serverOn);
  }finally{clearTimeout(timeout)}
}
async function changePush(e,enable){
  if(!e.isTrusted || pushBusy || !$('pushDialog').open || !pushInfo ||
     document.hidden || (!full && document.body.style.visibility==='hidden'))return;
  const info=pushInfo, epoch=++pushEpoch;
  const current=()=>epoch===pushEpoch && !!$('pushBtn');
  pushBusy=true;
  $('previewOptions').hidden=true;
  pushStatus(enable?'Enabling…':'Disabling…');
  try{
    if(enable){
      if(!info.reg || (!full && !installedApp()))throw Error();
      // Ask on the click stack, before any fetch/registration waits.
      const permission=Notification.permission==='granted'?'granted':await Notification.requestPermission();
      if(!current())return;
      if(permission!=='granted'){
        pushStatus(permission==='denied'?'Notifications blocked in device settings':'Permission not granted',
          false,permission!=='denied',info.serverOn||!!info.sub);return;
      }
      const sub=info.sub||await info.reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:info.key});
      if(!current())return;
      info.sub=sub;
      if(!await pushPost('enable',subscriptionData(sub)))throw Error();
      if(current())rememberPushChoice(true);
      if(current() && previewCapable()){
        pushBusy=false;
        await readPush();
      }else if(current())pushStatus('Notifications on',true);
      pushChanged();
    }else{
      if(full&&!info.sub)throw Error();
      if(!await pushPost('disable',full?{endpoint:info.sub.endpoint}:{}))throw Error();
      if(!current())return;
      // Gate owns the subscription for a family, not a shared origin-wide setting.
      rememberPushChoice(false);
      // Remove local consent as well; an old browser grant cannot auto-enable Gate.
      if(info.sub)await info.sub.unsubscribe();
      if(!current())return;
      info.sub=null;
      pushChanged();
      pushStatus('Notifications off',false,!!info.reg&&Notification.permission!=='denied');
    }
  }catch{
    if(current())pushStatus('Change not confirmed · reopen to check',false,false,!!info.sub||info.serverOn);
  }finally{pushBusy=false}
}

function forgetPushDevice(){
  pushEpoch++;
  pushInfo=null;
}
