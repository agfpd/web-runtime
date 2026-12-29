import { gateLocked, localOnly, pausedTab } from '../connection/gate.js';
import { fetchJson } from '../connection/transport.js';
import { esc } from '../dialog/markdown.mjs';
import { peerActivity } from './activity.js';
import { peerWork } from './order.mjs';
import { agentRows, primaryRuntime, quotaWindows } from './quotas.mjs';
import { glyphFor, runtimeColor } from './runtime.mjs';
import { fleetPeer } from './snapshot.js';
import { selectedPeer } from '../navigation/select.js';
import { liveTurn } from '../turns/state.js';
import { $ } from '../ui/dom.js';
export { clearLimits, liveAgents, loadLimits, refreshLimitsAfterTurn, syncLimitView };

let limitEpoch=0,limitView,expiry,limitAfterTurn;
function showLimits(on){
  $('limits').setAttribute('aria-expanded',String(on));
  $('limitDetails').hidden=!on;
}
function clearLimits(){
  ++limitEpoch;limitView=null;clearTimeout(expiry);clearTimeout(limitAfterTurn);
  if(!$('limits'))return;
  showLimits(false);
  $('chatPeer').dataset.engine='';
  $('limitDetails').replaceChildren();
  $('limits').replaceChildren();
  $('limits').removeAttribute('aria-label');
}
function refreshLimitsAfterTurn(peer){
  clearTimeout(limitAfterTurn);
  limitAfterTurn=setTimeout(()=>{
    if(peer===selectedPeer&&!document.hidden&&!localOnly())loadLimits();
  },300);
}
function liveAgents(peer){
  const p=fleetPeer(peer);
  if(p?.intelligence!=='artificial')return [];
  const live=[...new Set(agentRows(p).filter(r=>r.status==='live').map(r=>r.runtime))].sort();
  const first=live.includes(p.last_active_runtime)?p.last_active_runtime:p.default_runtime;
  return live.includes(first)?[first,...live.filter(rt=>rt!==first)]:live;
}
function limitModel(rt,value){
  const title=s=>s.charAt(0).toUpperCase()+s.slice(1);
  const id=value?.model;
  let model='';
  if(typeof id==='string'&&/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)&&
     !/(?:^|[_.-])(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|bearer|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza|eyJ)|\.\.|^[a-f0-9]{24,}$|^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)){
    const claude=id.match(/^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/i);
    if(claude)model='Claude '+title(claude[1])+' '+claude[2]+'.'+claude[3];
    else if(/^gpt-\d/i.test(id))model=id.replace(/^gpt/i,'GPT').replace(/-([a-z])/ig,(_,c)=>' '+c.toUpperCase());
    else model=id;
  }
  const effort=['none','minimal','low','medium','high','xhigh','ultra','max'].includes(value?.effort)?title(value.effort):'';
  const used=value?.contextUsed,capacity=value?.contextWindow;
  const context=model&&(rt==='codex'||rt==='claude')&&Number.isSafeInteger(used)&&Number.isSafeInteger(capacity)&&
    used>0&&used<=capacity&&capacity<=1_000_000_000?
    {used,capacity,title:'Контекст '+used.toLocaleString('ru-RU')+' / '+capacity.toLocaleString('ru-RU')}:null;
  return {model,effort,context};
}
function contextMeter(rt,{used,capacity,title}){
  const compact=n=>n<1000?String(n):Math.round(n/1000)+'k';
  // Only the visible numbers are rounded. The track starts at twelve.
  return '<span class="limit-context" role="img" title="'+esc(title)+'" aria-label="'+esc(title)+'">'+
    '<svg class="context-ring" aria-hidden="true" viewBox="0 0 14 14" fill="none" stroke-width="2.5">'+
    '<circle class="context-track" cx="7" cy="7" r="5.5"/>'+
    '<circle class="context-arc" cx="7" cy="7" r="5.5" stroke="'+runtimeColor(rt)+'" transform="rotate(-90 7 7)"'+
    ' pathLength="100" stroke-dasharray="'+(100*used/capacity)+' 100"/></svg>'+
    '<span>'+compact(used)+'/'+compact(capacity)+'</span></span>';
}
const limitClock=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
function limitRuntimeName(rt){
  return rt==='codex'?'Codex':rt==='claude'?'Claude':rt==='opencode'?'OpenCode':rt;
}
function limitSummary(rt,data,windows){
  const {model,effort,context}=limitModel(rt,['codex','claude','opencode'].includes(rt)?data?.models?.[rt]:null);
  const label=[model,effort].filter(Boolean).join(' · ')||limitRuntimeName(rt);
  const dot=context?'':glyphFor({runtime:rt,status:'live'},'Текущий');
  const name='<span class="limit-name">'+esc(model||effort||label)+'</span>'+(model&&effort?'<span> · '+esc(effort)+'</span>':'');
  const parts=windows.flatMap((w,i)=>w?[[i?'7d':'5h',w.remaining+'%','↻ '+w.reset]]:[]);
  const text=parts.map(p=>p.join(' ')).join(' · ')||(context?'Лимиты: нет данных':'нет данных');
  const slots=parts.map(([period,left,reset])=>'<span class="limit-window">'+period+
    ' <span>'+esc(left)+'</span> '+esc(reset)+'</span>').join('<span class="limit-sep"> · </span>');
  const row=document.createElement('span');
  row.className=context?'limit-row with-context':'limit-row';row.dataset.runtime=rt;
  row.setAttribute('aria-label',rt+': '+[label,context?.title,text].filter(Boolean).join(', '));
  row.innerHTML='<span class="limit-summary"><span class="limit-model" title="'+esc(label)+'">'+dot+name+'</span>'+
    (context?contextMeter(rt,context):'')+'<span class="limit-windows">'+(slots||esc(text))+'</span></span>';
  return row;
}
function quotaRow({runtime:rt,status,activity},current,windows){
  const state=rt===current?'Текущий':status==='live'?(activity==='working'?'В работе':'Доступен'):
    status==='asleep'?'Спит':status==='booting'?'Запускается':status==='stopped'?'Остановлен':'Неизвестно';
  const cells=windows.some(Boolean)?windows.map(w=>w?
    '<td><b>'+w.remaining+'%</b><small>'+esc(w.reset)+'</small></td>':
    '<td class="no-quota">Нет данных</td>').join(''):'<td class="no-quota" colspan="2">Нет данных</td>';
  return '<tr data-runtime="'+esc(rt)+'"'+(rt===current?' aria-current="true"':'')+'><th scope="row">'+
    '<span class="quota-name">'+glyphFor({runtime:rt,status},state)+esc(limitRuntimeName(rt))+'</span><small>'+state+'</small></th>'+cells+'</tr>';
}
function paintLimits(){
  clearTimeout(expiry);
  if(!limitView||!$('limits')||gateLocked())return;
  const {agents,current,data}=limitView;
  $('chatPeer').dataset.engine=current||'';
  const now=Date.now(),today=limitClock.format(now).slice(0,5);
  let next=Infinity,summary;
  const rows=agents.map(agent=>{
    const windows=quotaWindows(agent,data,now).map(w=>{
      if(!w)return null;
      next=Math.min(next,w.resetAt*1000);
      const date=limitClock.format(w.resetAt*1000).replace(',','');
      return {remaining:w.remaining,reset:date.startsWith(today)?date.slice(-5):date};
    });
    if(agent.runtime===current)summary=limitSummary(current,data,windows);
    return quotaRow(agent,current,windows);
  });
  const button=$('limits');
  button.replaceChildren(summary||'Лимиты');
  button.setAttribute('aria-label','Лимиты по средам'+(summary?'. '+summary.getAttribute('aria-label'):''));
  $('limitDetails').innerHTML='<table><thead><tr><th scope="col">Лимиты</th><th scope="col">5 часов</th>'+
    '<th scope="col">7 дней</th></tr></thead><tbody>'+rows.join('')+'</tbody></table>'+
    (Number.isFinite(next)?'<p>По данным сеансов · Сброс по МСК</p>':'');
  if(Number.isFinite(next))expiry=setTimeout(paintLimits,Math.max(1,next-Date.now()));
}
// Summary events can pick a different running agent without changing the
// Fleet membership. Reproject the same scoped response, never send a command.
function syncLimitView(){
  if(!limitView||limitView.peer!==selectedPeer||gateLocked())return;
  const p=fleetPeer(selectedPeer);
  const agents=agentRows(p);
  if(!agents.length)return clearLimits();
  const busy=peerWork(p,peerActivity)?.runtime||liveTurn(selectedPeer)?.runtime;
  const current=primaryRuntime(p,agents,busy);
  const layout=JSON.stringify([current,...agents.map(r=>[r.runtime,r.status,r.activity])]);
  if(layout===limitView.layout)return;
  Object.assign(limitView,{agents,current,layout});
  paintLimits();
}
async function loadLimits(force=true){
  const peer=selectedPeer,p=fleetPeer(peer);
  if(!peer||gateLocked()||pausedTab()||!$('fleetLoad')?.hidden||!agentRows(p).length)return clearLimits();
  const runtimes=liveAgents(peer);
  const oc=runtimes.includes('opencode')&&p.runtimes.find(r=>r.runtime==='opencode');
  const key=JSON.stringify([peer,oc?.model,...runtimes]);
  if(key!==limitView?.key){
    if(peer!==limitView?.peer)clearLimits();
    ++limitEpoch;
    limitView={peer,key};
    force=true;
  }
  syncLimitView();
  if(!force||!runtimes.some(rt=>rt==='codex'||rt==='claude'||rt==='opencode'))return;
  clearTimeout(limitAfterTurn);
  const epoch=++limitEpoch;
  const {body,status}=await fetchJson('/api/runtime-limits?peer='+encodeURIComponent(peer),{cache:'no-store'});
  if(epoch!==limitEpoch||selectedPeer!==peer||gateLocked()||pausedTab())return;
  limitView.data=status===200&&body?.peer===peer?body:null;
  paintLimits();
}
// A pointer inspection must not move the caret, dismiss the keyboard or
// create a navigation entry. Tab/Enter and native scrolling remain available.
for(const id of ['limits','limitDetails'])$(id).addEventListener('mousedown',e=>{
  if(document.activeElement===$('input'))e.preventDefault();
});
$('limits').onclick=()=>{
  if(!limitView||gateLocked())return;
  $('warnList').classList.remove('open');
  showLimits($('limitDetails').hidden);
};
for(const event of ['pointerdown','focusin'])document.addEventListener(event,e=>{
  if($('limitDetails')?.hidden===false&&!e.target.closest('#limits,#limitDetails'))showLimits(false);
},true);
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&$('limitDetails')?.hidden===false){
    e.preventDefault();e.stopPropagation();
    if(document.activeElement===$('limitDetails'))$('limits').focus({preventScroll:true});
    showLimits(false);
  }
},true);
window.addEventListener('gate-suspend',clearLimits);
document.addEventListener('visibilitychange',()=>{if(pausedTab())clearLimits()});
setInterval(()=>{if(selectedPeer&&!document.hidden)loadLimits()},60000);
