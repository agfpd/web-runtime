import { esc } from '../dialog/markdown.mjs';
import { fmtTs } from '../dialog/messages.js';
import { runtimeColor } from '../fleet/runtime.mjs';
import { actionCount, actionIcon, actionView, groupView, helperView, localActivity } from './actions.mjs';
import { renderCommentHtml } from './comments.js';
import { disclosureFor } from './disclosure.js';
import { iapSlot } from './iap.js';
import { fmtDur } from './metrics.js';
import { actionChevron, hasDeliveredReply, iapTitle, isOwnerIap, unresolvedAction } from './replies.js';
export { actionRows, renderInboundHtml, workDuration };

function renderStepHtml(s, i, tkey, live=false) {
  if(s.kind==='inbound')return inboundCardHtml(s,s.open,' data-turn="'+esc(tkey)+'" data-step="'+i+'"');
  if(s.kind==='text'&&s.phase!=='helper'){
    if(s.phase==='final_answer'&&hasDeliveredReply(s,tkey))return '';
    return renderCommentHtml(s,i,tkey);
  }
  const v=actionView(s,live);
  const problem=unresolvedAction(s,v.state);
  const privateStep=!!s.detailId;
  const peerMessage=s.outbound&&!isOwnerIap(s);
  const inline=!privateStep&&!s.outbound&&(s.input!=null||s.output!=null);
  const flat=!privateStep&&!inline;
  const open=privateStep?!!disclosureFor(s):s.open;
  const cls='tcard'+(s.outbound?' outbound':'')+(problem?' unresolved':'')+(v.state==='unknown'?' uncertain':'')+
    (v.state==='error'||s.isError?' err':v.state==='done'?' done':'')+(open?' open':'')+
    (privateStep?' private':flat&&!peerMessage?' flat':'');
  // Signed captions use the existing short-lived owner channel. No
  // guessing subjects from arguments or requests for tool details here.
  const caption=/^[a-f0-9]{32}$/.test(s.webTitleId)&&['MCP','Computer Use','Web'].includes(s.tool)
    ? '<span class="web-caption" data-caption="'+esc(s.tool)+'" data-iap-id="'+s.webTitleId+'"></span>':'';
  const label=s.outbound?iapTitle(s):v.label;
  let message='',body='';
  if(s.outbound&&(peerMessage?s.open:!hasDeliveredReply(s,tkey))){
    message=s.input?'<div class="inbody">'+esc(s.input)+(s.inputTruncated?' …':'')+'</div>':'';
    if(s.messageId)message=iapSlot(s,message);
  }
  if(peerMessage){
    if(s.open&&!message)message='<div class="intrunc">Исходное сообщение не записано.</div>';
    const details=privateStep&&s.open?'<button type="button" class="iap-details" aria-expanded="'+!!open+'">Квитанция'+
      actionChevron+'</button><div class="tbody"></div>':'';
    return '<div class="'+cls+'" data-turn="'+esc(tkey)+'" data-step="'+i+'">'+
      '<button type="button" class="thdr iap-toggle" aria-expanded="'+!!s.open+'">'+
      actionIcon(v.icon)+'<span class="tname">'+esc(label)+'</span>'+actionChevron+'</button>'+message+details+'</div>';
  }
  if(inline&&open)for(const key of ['input','output']){
    if(s[key]===undefined)continue;
    body+='<pre class="io" data-field="'+key+'"><span class="iolabel">'+(key==='input'?'Ввод':'Результат')+
      (s[key+'Truncated']?' · фрагмент':'')+'</span>'+esc(s[key])+'</pre>';
  }
  return '<div class="'+cls+'" data-turn="'+esc(tkey)+'" data-step="'+i+'">'+
    '<div class="thdr"'+(flat?'':' role="button" tabindex="0" aria-expanded="'+!!open+'"')+'>'+
    actionIcon(v.icon)+'<span class="tname"><span class="action-label">'+esc(label)+'</span>'+caption+'</span>'+
    (flat?'':actionChevron)+'</div>'+message+(flat?'':'<div class="tbody">'+body+'</div>')+'</div>';
}

// A deterministic little rosette: the same name uses the same shape
// and hue in every group, independent of order and stream timing.
function helperMark(name){
  let hash=2166136261;
  for(const c of name)hash=Math.imul(hash^c.charCodeAt(0),16777619);
  const petals=4+(hash>>>0)%3;
  return '<svg class="helper-mark" style="--hue:'+(hash>>>16)%360+'" aria-hidden="true" viewBox="0 0 16 16" fill="currentColor">'+
    Array.from({length:petals},(_,i)=>'<ellipse cx="8" cy="4.8" rx="3.1" ry="4.2" opacity=".72" transform="rotate('+
      (i*360/petals)+' 8 8)"/>').join('')+'<circle cx="8" cy="8" r="1.6" fill="var(--bg)" opacity=".45"/></svg>';
}
function helperGroup(t,entries){
  const key='helper:'+entries[0].idx,open=!!t.groups?.has(key);
  const rows=entries.map(({step,idx})=>({idx,...helperView(step.text)}));
  const names=[...new Set(rows.map(r=>r.name||'Помощник'))];
  const short=names.slice(0,3);
  const who=names.length>3?short.join(', ')+' и ещё '+(names.length-3):
    short.length===1?short[0]:short.slice(0,-1).join(', ')+' и '+short.at(-1);
  const last=rows.at(-1).kind;
  // A follow-up can reopen a completed task. Anonymous events cannot
  // establish identity, so never infer an aggregate from them.
  const latest=new Map(rows.map(r=>[r.name,r.kind]));
  const done=[...latest.values()].filter(kind=>kind==='Завершено').length;
  let summary='Обновления: '+who;
  if(rows.length===1||!latest.has('')&&names.length===1)summary=who+' · '+(last==='Запущен'?'Запуск':last);
  else if(!latest.has('')&&last==='Завершено'){
    summary=done===names.length?who+' завершили работу':
      who+' · '+actionCount(done,'агент завершил','агента завершили','агентов завершили')+' работу';
  }
  const title=esc(summary).replace(/\d+ агент(?:а|ов)?(?= )/,'<span class="helper-count">$&</span>');
  const body=open?rows.map(r=>'<div class="tcard helper-row flat" data-step="'+r.idx+'" data-turn="'+esc(t.key)+'">'+
    '<div class="thdr">'+helperMark(r.name||'Помощник')+'<span class="tname">'+esc(r.label)+'</span></div></div>').join(''):'';
  return '<div class="action-group helper-group" data-group="'+key+'"><button type="button" class="group-toggle" aria-expanded="'+open+'">'+
    '<span class="helper-marks">'+short.map(helperMark).join('')+'</span><span class="tname">'+title+'</span>'+
    actionChevron+'</button><div class="group-body">'+body+'</div></div>';
}

// Group consecutive *observed* operations, never infer that a particular
// script caused its neighbour. The disclosure retains exact source order,
// including wrappers. A message, helper, pending result or error is a fence.
function actionRows(t,block){
  const runs=[];
  const focused=document.activeElement?.closest('.tcard');
  const focusIdx=focused?.dataset.turn===t.key&&!focused.closest('.action-group')?Number(focused.dataset.step):-1;
  const push=(entry,family,wrappers=[])=>{
    let run=runs.at(-1);
    if(!family||family!==run?.family){
      run={family,entries:[],actions:[]};
      runs.push(run);
    }
    run.entries.push(...wrappers,entry);
    run.actions.push(entry.step);
  };
  let wrappers=[];
  const flush=()=>{
    for(const entry of wrappers)push(entry,'script');
    wrappers=[];
  };
  for(const entry of block.steps){
    const s=entry.step;
    if(s.kind==='text'&&s.phase==='helper'){
      flush();push(entry,'helper');continue;
    }
    // Do not reparent a standalone control while its command is being
    // inspected (including the transition from running to completed).
    const inspected=disclosureFor(s)?.card;
    if((!s.kind||s.kind==='tool')&&entry.idx!==focusIdx&&
       (!inspected||inspected.closest('.action-group'))){
      const v=actionView(s,t.live);
      if(v.state==='done'&&s.scriptCompleted&&(s.tool==='exec'||s.tool==='wait')&&!s.mcpServer){
        wrappers.push(entry);
        continue;
      }
      if(v.family&&!s.webTitleId){
        push(entry,localActivity(v.family)?'local':v.family,wrappers);
        wrappers=[];
        continue;
      }
    }
    flush();
    push(entry,'');
  }
  flush();
  return runs.map(({entries,actions,family})=>{
    if(family==='helper')return helperGroup(t,entries);
    const inner=entries.map(({step,idx})=>renderStepHtml(step,idx,t.key,t.live)).join('');
    if(entries.length===1)return inner;
    const key=String(entries[0].idx);
    const v=groupView(actions,t.live);
    const open=!!t.groups?.has(key)||entries.some(({step})=>disclosureFor(step)||step.open);
    return '<div class="action-group" data-group="'+key+'"><button type="button" class="group-toggle" aria-expanded="'+open+'">'+
      actionIcon(v.icon)+'<span>'+esc(v.label)+'</span>'+actionChevron+'</button><div class="group-body">'+inner+'</div></div>';
  }).join('');
}

// Cause and mid-turn receipts use the same disclosure. A closed peer
// message has neither a body nor a signed slot for reconcileIap to fetch.
function inboundCardHtml(inb, open, attrs) {
  const rt = inb.fromRuntime || '';
  const peerMessage=!isOwnerIap(inb);
  const meta = [];
  const wire=inb.sentAt||'';
  const absolute=/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/.test(wire)&&Number.isFinite(Date.parse(wire));
  // A bare IAP wall clock is not UTC. Prefer an actual receipt instant
  // where available, without assigning the envelope an invented offset.
  const stamp=absolute?fmtTs(wire):Number.isSafeInteger(inb.at)?'Получено '+fmtTs(inb.at):wire&&wire+' · без часового пояса';
  if(stamp)meta.push('<span class="ints" title="'+esc(wire)+'">'+esc(stamp)+'</span>');
  if (inb.topic) meta.push('<span class="intopic">' + esc(inb.topic) + '</span>');
  if (inb.attachments && inb.attachments.length) meta.push('<span class="inatt">📎 ' + inb.attachments.length + '</span>');
  const who='<span class="incaret">◂ IAP</span><span class="infrom">'+esc(inb.from)+'</span>'+
    (rt?'<span class="inrt" style="color:'+runtimeColor(rt)+'">'+esc(rt)+'</span>':'');
  const header=peerMessage?'<button type="button" class="inmeta iap-toggle" aria-expanded="'+!!open+'">'+
    '<span class="iap-who">'+who+meta.join('')+'</span>'+actionChevron+'</button>':
    '<div class="inmeta">'+who+meta.join('')+'</div>';
  const start='<div class="inbound"'+attrs+'>'+header;
  if(peerMessage&&!open)return start+'</div>';
  const longBody = !peerMessage&&(inb.body.length > 180 || inb.body.split('\n').length > 4);
  const bodyCls = 'inbody' + (open ? ' open' : (longBody ? ' clamp' : ''));
  const more = longBody
    ? '<button class="inmore" type="button">' + (open ? 'Свернуть' : 'Читать целиком') + '</button>' : '';
  const trunc = inb.bodyTruncated
    ? '<div class="intrunc">Показана часть сообщения · лимит 32 КБ</div>' : '';
  const preview='<div class="' + bodyCls + '">' + esc(inb.body) + '</div>' + trunc + more;
  return start+(inb.messageId?iapSlot(inb,preview):preview)+'</div>';
}
function renderInboundHtml(t) {
  return t.inbound ? inboundCardHtml(t.inbound, t.inboundOpen, '') : '';
}

function workDuration(ms){
  return fmtDur(ms).replace('h',' ч').replace('m',' мин').replace('s',' с');
}
