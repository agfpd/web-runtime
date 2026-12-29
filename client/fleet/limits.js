import { gateLocked, localOnly, pausedTab } from '../connection/gate.js';
import { fetchJson } from '../connection/transport.js';
import { esc } from '../dialog/markdown.mjs';
import { glyphFor, runtimeColor } from './runtime.mjs';
import { fleetPeer } from './snapshot.js';
import { selectedPeer } from '../navigation/select.js';
import { $ } from '../ui/dom.js';
export { clearLimits, liveAgents, loadLimits, refreshLimitsAfterTurn };

let limitEpoch=0,limitKey='',expiry,limitAfterTurn;
function clearLimits(){
  ++limitEpoch;limitKey='';clearTimeout(expiry);clearTimeout(limitAfterTurn);
  $('limits')?.replaceChildren();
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
  const live=[...new Set((p.runtimes||[]).filter(r=>r.status==='live'&&
    (r.agent===true||r.agent!==false&&['codex','claude','opencode'].includes(r.runtime))).map(r=>r.runtime))].sort();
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
function paintLimits(runtimes,data){
  const fmt=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
  const today=fmt.format(Date.now()).slice(0,5);
  let next=Infinity;
  const rows=runtimes.map(rt=>{
    const values=['claude','codex'].includes(rt)&&Array.isArray(data?.[rt])?data[rt]:[];
    const {model,effort,context}=limitModel(rt,['codex','claude','opencode'].includes(rt)?data?.models?.[rt]:null);
    const label=[model,effort].filter(Boolean).join(' · ');
    const dot=context?'':glyphFor({runtime:rt,status:'live'});
    const name='<span class="limit-name">'+esc(model||effort)+'</span>'+(model&&effort?'<span> · '+esc(effort)+'</span>':'');
    const windows=[300,10080].flatMap(minutes=>{
      const matches=values.filter(w=>w?.minutes===minutes);
      const w=matches[0];
      if(matches.length!==1||!Number.isInteger(w.remaining)||w.remaining<0||w.remaining>100||
         !Number.isSafeInteger(w.resetAt)||w.resetAt*1000<=Date.now()||w.resetAt*1000>Date.now()+minutes*60000+1000)return [];
      next=Math.min(next,w.resetAt*1000);
      const date=fmt.format(w.resetAt*1000).replace(',','');
      return [[minutes===300?'5h':'7d',w.remaining+'%','↻ '+(date.startsWith(today)?date.slice(-5):date)]];
    });
    const text=windows.map(parts=>parts.join(' ')).join(' · ')||(context?'Лимиты: нет данных':'нет данных');
    const slots=windows.map(([period,left,reset])=>'<span class="limit-window">'+period+
      ' <span>'+esc(left)+'</span> '+esc(reset)+'</span>').join('<span class="limit-sep"> · </span>');
    const row=document.createElement('span');
    row.className=context?'limit-row with-context':'limit-row';row.dataset.runtime=rt;
    row.setAttribute('aria-label',rt+': '+[label,context?.title,text].filter(Boolean).join(', '));
    row.innerHTML=(label?'':dot)+'<span class="limit-summary">'+
      (label?'<span class="limit-model" title="'+esc(label)+'">'+dot+name+'</span>':'')+
      (context?contextMeter(rt,context):'')+'<span class="limit-windows">'+(slots||esc(text))+'</span></span>';
    return row;
  });
  $('limits')?.replaceChildren(...rows);
  clearTimeout(expiry);
  if(Number.isFinite(next))expiry=setTimeout(()=>paintLimits(runtimes,data),Math.max(1,next-Date.now()));
}
async function loadLimits(force=true){
  const peer=selectedPeer;
  if(!peer||gateLocked()||pausedTab()||!$('fleetLoad')?.hidden)return clearLimits();
  const runtimes=liveAgents(peer);
  const oc=runtimes.includes('opencode')&&fleetPeer(peer)?.runtimes.find(r=>r.runtime==='opencode');
  const key=JSON.stringify([peer,oc?.model,...runtimes]);
  if(key!==limitKey){
    clearLimits();limitKey=key;paintLimits(runtimes,null);
  }else if(!force)return;
  if(!runtimes.some(rt=>rt==='codex'||rt==='claude'||rt==='opencode'))return;
  clearTimeout(limitAfterTurn);
  const epoch=++limitEpoch;
  const {body,status}=await fetchJson('/api/runtime-limits?peer='+encodeURIComponent(peer),{cache:'no-store'});
  if(epoch!==limitEpoch||selectedPeer!==peer||gateLocked()||pausedTab())return;
  paintLimits(runtimes,status===200&&body?.peer===peer?body:null);
}
window.addEventListener('gate-suspend',clearLimits);
document.addEventListener('visibilitychange',()=>{if(pausedTab())clearLimits()});
setInterval(()=>{if(selectedPeer&&!document.hidden)loadLimits()},60000);
