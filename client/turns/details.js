import { continuousTab, gateLocked, localOnly, pausedTab } from '../connection/gate.js';
import { allowed, full, meta } from '../connection/profile.js';
import { clearLabels, refreshActivityLabels } from '../fleet/activity.js';
import { notePosition, preserveReading, syncReading } from '../history/position.js';
import { present } from '../navigation/screens.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { DETAIL_IDLE, clearDisclosure, detailToggle, disclosureFor, dropDetail, rearmDisclosures, registerDisclosure, touchDisclosure, unpinDisclosure } from './disclosure.js';
import { hasIapBody, rearmIap, reconcileIap, touchIap, unpinIap } from './iap.js';
import { hasDeliveredReply } from './replies.js';
import { turnById } from './state.js';
import { $ } from '../ui/dom.js';
export { PULSE_LIMIT, applyMode, detailLease, detailMode, detailRequest, disclose, modeVisible, readMode, usableDetail };

let detailMode=null, modeVersion=0, detailLease=0, leaseTimer, renewTimer;
for(const event of ['pointerdown','wheel','keydown','touchmove','focusin'])document.addEventListener(event,e=>{
  if(!e.isTrusted)return;
  if(event!=='focusin')unpinIap();
  touchIap(e.target.closest?.('[data-iap-id]')?.dataset.iapId);
  touchDisclosure(e.target.closest?.('.tcard.private.open'));
},{capture:true,passive:true});
function modeVisible(){
  return !!meta?.toolDetails && !localOnly() && !gateLocked() && !pausedTab() && !!$('detailBtn') && navigator.onLine!==false;
}
const PULSE_LIMIT=600000;
function applyMode(value,age=null){
  if(!modeVisible()||typeof value?.enabled!=='boolean'||!/^[a-f0-9]{32}$/.test(value?.revision))value=null;
  modeVersion++;
  clearTimeout(leaseTimer);clearTimeout(renewTimer);
  if(!value?.enabled||value.revision!==detailMode?.revision||detailLease<=Date.now()){clearDisclosure();clearLabels()}
  if(!value||value.revision!==detailMode?.revision)$('detailDialog')?.close();
  const entering=value?.enabled&&value.revision!==detailMode?.revision;
  detailMode=value;
  const ttl=age===null?15000:PULSE_LIMIT-age;
  detailLease=value?.enabled?Date.now()+ttl:0;
  const btn=$('detailBtn');
  if(!btn)return;
  btn.hidden=!meta?.toolDetails;
  btn.textContent=value?(value.enabled?'Detailed':'Standard'):'Mode · retry';
  document.body.classList.toggle('detailed',!!value?.enabled);
  if(value?.enabled){
    if(entering){refreshActivityLabels();reconcileIap()}
    leaseTimer=setTimeout(()=>applyMode(null),ttl);
    if(age===null)renewTimer=setTimeout(()=>readMode(),10000);
  }
}
async function detailRequest(path,payload,controller,diagnostic){
  const headers={'Content-Type':'application/json','X-Owner':'1'};
  if(path==='/api/tool-detail')headers['X-Action-View']='1';
  if(!full)headers['X-Session-Family']=receiptScope;
  else if(payload?.peer)headers['X-Iapeer-Peer']=payload.peer;
  const abort=controller||new AbortController();
  const timer=setTimeout(()=>abort.abort(),4000);
  try{
    const r=await fetch(path,{cache:'no-store',redirect:'error',signal:abort.signal,
      ...(payload?{method:'POST',headers,body:JSON.stringify(payload)}:{})});
    if(diagnostic)diagnostic.status=r.status;
    if(r.status===200)return await r.json();
  }catch{}finally{clearTimeout(timer)}
  return null;
}
async function readMode(payload){
  if(!modeVisible())return;
  const version=++modeVersion;
  const v=await detailRequest('/api/detail-mode',payload);
  if(version===modeVersion)applyMode(v);
}
$('detailBtn').onclick=()=>{
  if(!detailMode){readMode();return}
  if(detailMode.enabled){
    const revision=detailMode.revision;
    applyMode(null);
    readMode({enabled:false,revision});
  }else present($('detailDialog'));
};
$('detailCancel').onclick=()=>$('detailDialog').close();
$('detailConfirm').onclick=e=>{
  if(!e.isTrusted||!detailMode||detailMode.enabled||!$('detailDialog').open)return;
  $('detailDialog').close();
  readMode({enabled:true,revision:detailMode.revision});
};
// Present only complete, losslessly round-trippable command records.
// One JSON layer only: no shell parsing, quoting, substitution or markdown.
function showCommand(line,label,tool,value){
  if(typeof value!=='string'||!/^\s*[\[{]/.test(value))return false;
  let record;
  try{
    record=JSON.parse(value);
    // Keep unusual encodings, duplicate keys and rounded numbers verbatim.
    if(JSON.stringify(record)!==value.replace(/"(?:[^"\\]|\\.)*"|\s+/g,m=>m[0]==='"'?m:''))return false;
  }catch{return false}
  const array=Array.isArray(record);
  const shell=line.dataset.field==='input'&&['Shell','shell','exec_command','Bash','bash'].includes(tool);
  const argv=shell&&array&&record.every(v=>typeof v==='string');
  const command=argv||shell&&['cmd','command'].some(k=>typeof record[k]==='string');
  if(!Object.keys(record).length)return false;
  const args=Object.entries(record);
  if(args.length>256||args.some(([key,v])=>!/^[-a-zA-Z0-9_]{1,64}$/.test(key)||
      typeof v==='string'&&/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(v)))return false;
  const list=document.createElement('span');
  list.className='argv';
  const simple=argv&&record.length===3&&/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh|dash)$/.test(record[0])&&
    ['-c','-lc'].includes(record[1])&&record[2]!=='';
  if(command)label.textContent='Команда';
  if(simple){
    const command=document.createElement('span');
    command.className='shell-line';list.append(command);
    label.textContent='Команда';
  }
  for(const [key,v] of args){
    const arg=document.createElement('span'),name=document.createElement('span');
    name.className='arg-name';
    name.textContent=(argv?'argv['+key+']':array?'['+key+']':key)+(v===''?' · пустая строка':typeof v==='string'?'':' · JSON');
    arg.className='arg-value';
    arg.textContent=typeof v==='string'?v:JSON.stringify(v,null,2);
    if(!simple)list.append(name,arg);
    else if(key==='2')list.append(arg);
    else list.firstChild.append(...(key==='1'?[' ',arg]:[arg]));
  }
  line.append(list);
  return true;
}
// Keep native diff coloring without dropping secondary paths, deleted
// content, move targets or unfamiliar fields from the recorded change.
function patchRows(value){
  if(value.startsWith('{')){
    try{
      const files=JSON.parse(value);
      if(JSON.stringify(files,null,2)===value){
        const rows=[];
        for(const [path,change] of Object.entries(files)){
          if(!change||typeof change!=='object'||Array.isArray(change))break;
          rows.push('*** '+JSON.stringify(path));
          for(const [k,v] of Object.entries(change)){
            rows.push('*** '+JSON.stringify(k));
            rows.push(...(typeof v==='string'?v:JSON.stringify(v,null,2)).split('\n'));
          }
        }
        if(rows.length&&Object.values(files).every(c=>c&&typeof c==='object'&&!Array.isArray(c)))return rows;
      }
    }catch{}
  }
  return value.split('\n');
}
function patchStatus(s){
  return s.isError||s.outcome==='failed'?'Ошибка изменения':
    s.outcome==='finished'?'Изменения применены':'Результат изменения неизвестен';
}
function usableDetail(){
  return modeVisible() && detailMode?.enabled && Date.now()<detailLease;
}
async function disclose(card,s,t,refresh=false){
  const prior=disclosureFor(s);
  if(refresh){
    if(prior?.card!==card||!usableDetail())return;
    clearTimeout(prior.timer);
    prior.controller.abort();
  }else{
    if(prior){syncReading();dropDetail(prior);preserveReading();return}
    if(!usableDetail())return;
    unpinDisclosure();
  }
  const revision=detailMode.revision,peer=t.peer,turnId=t.key,detailId=s.detailId;
  const job={card,s,t,controller:new AbortController(),pin:prior?prior.pin:true,expires:prior?.expires??Date.now()+DETAIL_IDLE,mono:prior?.mono??performance.now()+DETAIL_IDLE};
  registerDisclosure(job,prior);
  if(disclosureFor(s)!==job)return;
  notePosition();
  const body=card.querySelector('.tbody');
  const show=text=>{
    syncReading();
    card.classList.add('open');detailToggle(card).setAttribute('aria-expanded','true');
    body.textContent=text;
    preserveReading();
  };
  if(!detailId){show('Нет доступа к деталям этого шага.');return}
  if(!refresh)show('Загружаю подробности…');
  const result=await detailRequest('/api/tool-detail',{peer,turnId,detailId,revision},job.controller,job);
  // A page that overlaps this request may have adopted the exact same
  // scoped detail handle into its durable record.
  t=job.t;s=job.s;
  if(disclosureFor(s)!==job||Date.now()>=job.expires||!card.isConnected||!usableDetail()||detailMode.revision!==revision||
    selectedPeer!==peer||!allowed(peer)||turnById(peer,turnId)!==t||t.steps[Number(card.dataset.step)]!==s)return;
  if(!result||result.peer!==peer||result.turnId!==turnId||result.detailId!==detailId||result.tool!==s.tool||result.revision!==revision){
    if([401,403,409].includes(job.status)){applyMode(null);readMode();return}
    show(({404:'Действие недоступно. Обновите историю.',403:'Нет доступа.',409:'Режим или сеанс изменился.',200:'Ответ не соответствует этому действию.'})[job.status]||'Не удалось получить данные. Сверните и снова раскройте шаг.');
    readMode();return;
  }
  syncReading();
  body.replaceChildren();
  if(result.unavailable){
    show(({missing:'Запись не найдена.',incomplete:'Запись неполная.',ambiguous:'Нет однозначного совпадения.',restricted:'Доступ к записи ограничен.',limit:'Достигнут лимит поиска.'})[result.unavailable]||'Подробности недоступны.')
    return
  }
  const outcome=result.outcome||s.outcome;
  const failed=result.isError||s.isError||outcome==='failed';
  const status=s.tool==='Patch'?patchStatus({outcome,isError:failed}):failed?'Ошибка':
    s.tool==='apply_patch'?'Запрос · применение не подтверждено':
    ({accepted:'Принято',pending:'Ждёт подтверждения',queued:'В очереди',unknown:'Результат неизвестен',finished:'Выполнено'})[outcome]||
    (result.completed||s.completed||result.output!==undefined?'Выполнено':t.live?'В процессе':'Результат не записан');
  const technical=[s.tool,s.mcpServer,s.mcpTool,s.actionName].filter(Boolean).join(' · ');
  body.append(document.createTextNode(technical+' · '+(result.source?result.source+' · ':'')+status));
  for(const key of ['label','input','output']){
    let value=result[key];
    const truncated=result[key+'Truncated'];
    if(key==='input'&&s.outbound&&s.messageId&&typeof value==='string'){
      const inline=card.querySelector('.iap-full');
      try{
        const call=JSON.parse(value);
        const message=call.arguments?.message;
        if(typeof message==='string'&&((hasIapBody(s.messageId)&&(!inline||message===inline.textContent))||
           (message===s.input&&hasDeliveredReply(s,t.key)))){
          delete call.arguments.message;
          value=JSON.stringify(call,null,2);
        }
      }catch{}
    }
    const reason=result[key+'Unavailable'];
    if(value===undefined&&!truncated&&!reason)continue;
    const line=document.createElement('pre'),label=document.createElement('span');
    line.dataset.field=key;line.className='io';label.className='iolabel';
    label.textContent=(key==='output'&&result.isError?'Ошибка':({input:'Ввод',output:'Вывод',label:'Описание'})[key])+(truncated?' · фрагмент':'');
    line.append(label);
    if(s.tool==='Patch'&&key==='input'&&!reason&&typeof value==='string'){
      label.textContent=(result.source==='codex'?'Изменения':'Файлы · изменения не записаны')+(truncated?' · фрагмент':'');
      const rows=value.length<500000?patchRows(value):null;
      if(!rows||rows.length>10000)line.append(document.createTextNode(value));
      else for(let i=0;i<rows.length;i++){
        const row=rows[i],span=document.createElement('span');
        span.className=row.startsWith('+')?'diff-add':row.startsWith('-')?'diff-del':row.startsWith('*** ')?'diff-file':'';
        span.textContent=row+(i<rows.length-1?'\n':'');
        line.append(span);
      }
    }else if(key==='label'||truncated||reason||!showCommand(line,label,s.tool,value))
      line.append(document.createTextNode(reason?'Недоступно: '+reason:typeof value==='string'?value:'Недоступно'));
    body.append(line);
  }
  if(!body.childElementCount)body.append(document.createTextNode(' · Подробности не записаны.'));
  else if(result.input===undefined&&!result.inputTruncated&&!result.inputUnavailable)body.append(document.createTextNode('Ввод не записан.'));
  else if(s.tool!=='Patch'&&result.output===undefined&&!result.outputTruncated&&!result.outputUnavailable)body.append(document.createTextNode('Результат пока не записан.'));
  preserveReading();
}
window.addEventListener('offline',()=>applyMode(null));
window.addEventListener('online',()=>readMode());
window.addEventListener('pageshow',e=>{if(e.persisted)readMode()});
document.addEventListener('visibilitychange',()=>{
  if(!continuousTab()){
    if(document.hidden)applyMode(null);else readMode();
    return;
  }
  // Timers may have been throttled. Do not renew the idle deadline from
  // visibility or leave an expired disclosure painted on a resumed page.
  if(document.hidden)return;
  if(detailMode?.enabled&&Date.now()>=detailLease)applyMode(null);
  if(!detailMode){readMode();return}
  rearmDisclosures();
  rearmIap();
});
