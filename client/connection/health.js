import { gateLocked, protectedView } from './gate.js';
import { full } from './profile.js';
import { waitingOn, waitingOnFleet } from './refresh.js';
import { present } from '../navigation/screens.js';
import { receiptScope } from '../receipts/vault.js';
import { $ } from '../ui/dom.js';
export { healthLabel, trackRefresh };

// OwnerGate only. Bounded aggregates for this page, never a request trace.
// Accept only enumerated phases/outcomes. Do not retain an error, request,
// response, timestamp per action, identity, or free-form label.
const healthRows=new Map();
let lastLock=null,lastRefresh=null,refreshRun=null;
const refreshLabels={fleet:'fleet snapshot',chat:'chat history',profile:'session profile',
  catchup:'message sync',dotStream:'chat stream',dotFleet:'fleet events',local:'local mode'};
function trackRefresh(){
  const visible=window.gateReady===true&&!document.hidden&&!protectedView()&&!$('refreshSpinner')?.hidden;
  if(visible){
    refreshRun??={start:performance.now(),labels:new Set()};
    for(const key of waitingOn())if(Object.hasOwn(refreshLabels,key))refreshRun.labels.add(refreshLabels[key]);
  }else if(refreshRun){
    lastRefresh={text:'Last indicator · '+[...refreshRun.labels].join(' + ')+' · '+Math.round(performance.now()-refreshRun.start)+' ms',until:Date.now()+180000};
    refreshRun=null;
  }
  if($('healthDialog')?.open)renderHealth();
}
document.addEventListener('visibilitychange',trackRefresh);
window.addEventListener('gate-suspend',trackRefresh);
window.addEventListener('gate-resume',trackRefresh);
const healthPhases={
  picker:'Photo picker',visibility:'Page',connectivity:'Browser',lock:'Access paused',
  access:'Access check',receipt:'Delivery check',photo:'Photo send',file:'File send',text:'Message send',voice:'Voice upload / recognition'
};
const healthNames={
  open:'open requested',change:'selection changed',cancel:'cancel event',started:'request started',
  hidden:'hidden',visible:'visible',offline:'offline event',online:'online event',
  timeout:'deadline exceeded',aborted:'aborted',network:'Fetch failed',invalid:'invalid response',
  suspended:'page suspended',renew:'session renewal'
};
function expireHealth(){
  if(lastRefresh&&lastRefresh.until<=Date.now())lastRefresh=null;
  if(lastLock&&lastLock.until<=Date.now())lastLock=null;
  for(const [key,row] of healthRows)if(row.until<=Date.now())healthRows.delete(key);
}
function healthLabel(result){
  if(Number.isInteger(result)&&result>=100&&result<=599){
    const hint={408:'request timeout',413:'too large',429:'busy or rate limited'}[result];
    return 'HTTP '+result+(hint?' · '+hint:'');
  }
  return typeof result==='string' && Object.hasOwn(healthNames,result)?healthNames[result]:null;
}
function renderHealth(){
  const list=$('healthRows');
  if(!list)return;
  const lines=Array.from(healthRows.values(),row=>
    row.name+' × '+row.count+(row.max?' · max '+row.max+' ms':''));
  const fleet=waitingOnFleet();
  if(fleet.length)lines.unshift('Waiting · '+fleet.map(key=>refreshLabels[key]).join(' + '));
  if(lastRefresh)lines.unshift(lastRefresh.text);
  if(refreshRun)lines.unshift('Indicator · '+waitingOn().map(key=>refreshLabels[key]).filter(Boolean).join(' + '));
  if(lastLock)lines.unshift(lastLock.text);
  list.textContent=lines.join('\n') || 'No recent checks';
}
// No identifiers, payloads, storage or network reporting. Duration counts
// only visible waiting, not the time spent outside the application.
window.gateLastLock=function(code,ms){
  const label=healthLabel(code);
  if(window.gateReady!==true||!label||!Number.isFinite(ms)||ms<0)return;
  lastLock={text:'Last access pause · '+label+' · visible '+Math.round(ms)+' ms',until:Date.now()+180000};
  if($('healthDialog')?.open)renderHealth();
};
window.gateHealth=function(phase,result,ms){
  if((window.gateReady!==true&&!full) || typeof phase!=='string' || !Object.hasOwn(healthPhases,phase) ||
     !Number.isFinite(ms) || ms<0 || !$('healthDialog'))return;
  const label=healthLabel(result);
  if(!label)return;
  expireHealth();
  const name=healthPhases[phase]+' · '+label;
  const row=healthRows.get(name)||{name,count:0,max:0,until:Date.now()+180000};
  row.count++;
  row.max=Math.max(row.max,Math.round(ms));
  if(!healthRows.has(name)&&healthRows.size>=24)healthRows.delete(healthRows.keys().next().value);
  healthRows.set(name,row);
  if($('healthDialog').open)renderHealth();
};
// Browser lifecycle signals are not evidence of the cause of a failed request.
document.addEventListener('visibilitychange',()=>window.gateHealth('visibility',document.hidden?'hidden':'visible',0));
for(const event of ['offline','online'])window.addEventListener(event,()=>window.gateHealth('connectivity',event,0));
$('healthBtn').onclick=()=>{
  if(!receiptScope || gateLocked())return;
  expireHealth();renderHealth();present($('healthDialog'));
};
$('healthClose').onclick=()=>$('healthDialog').close();
$('healthDialog').onclose=()=>{if($('healthRows'))$('healthRows').textContent=''};
setInterval(()=>{
  if(!healthRows.size&&!lastLock&&!lastRefresh)return;
  expireHealth();
  if($('healthDialog')?.open)renderHealth();
},15000);
