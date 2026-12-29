import { esc } from '../dialog/markdown.mjs';
import { actionView } from './actions.mjs';
import { fmtTokens, turnInfo } from './metrics.js';
import { actionChevron } from './replies.js';
import { actionRows, renderInboundHtml, workDuration } from './rows.js';
export { renderTurnHtml };

function workLabel(block,info){
  const t=block.turn;
  if(!block.lastWork)return info?info.slice(3):'Действия';
  if(!t.live)return t.incomplete?'Выполнение прервано':'Работал '+workDuration(t.durationMs||0);
  const s=block.steps.at(-1)?.step;
  if(s&&(!s.kind||s.kind==='tool')&&!s.completed&&!s.outcome&&s.output===undefined){
    const v=actionView(s,true);
    if(v.state==='running')return v.label;
  }
  return 'Работаю';
}
function renderTurnHtml(block) {
  const t=block.turn, active=!!(t.live&&block.lastWork);
  const collapsed=!block.outside&&!t.openBlocks?.has(block.ref);
  const failed=block.steps.some(({step:s})=>s.outbound&&(s.isError||s.outcome==='failed'));
  const info=block.outside?'':turnInfo(t,block,active);
  const head=block.outside?'':'<div class="thead" tabindex="0" role="button" aria-expanded="'+!collapsed+'">'+
    (active?'<span class="pulse"></span>':'')+'<span class="work-label">'+esc(workLabel(block,info))+'</span>'+
    (failed?'<span class="work-error" title="Ошибка отправки" aria-label="Ошибка отправки">!</span>':'')+
    (block.lastWork?'<span class="tinfo">'+info+'</span>':'')+actionChevron+'</div>';
  let body=collapsed?'':(block.startsTurn?renderInboundHtml(t):'')+actionRows(t,block);
  if(!collapsed&&block.lastWork&&!t.live&&t.tokens)body+='<div class="stats">'+esc(t.runtime||'')+' · '+fmtTokens(t.tokens)+'</div>';
  return '<div class="turn'+(active?' live':'')+(collapsed?' collapsed':'')+'" data-turn="'+esc(t.key)+'" data-block="'+esc(block.ref)+'">'+
    head+(body?'<div class="tlist">'+body+'</div>':'')+'</div>';
}
// END ACTION HISTORY
