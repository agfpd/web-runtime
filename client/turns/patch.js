import { retainInboundFiles } from '../attachments/cards.js';
import { gateLocked } from '../connection/gate.js';
import { invalidateBlock, preserveReading, syncReading } from '../history/position.js';
import { blocksForTurn } from '../history/projection.js';
import { paintedMarkup, rememberPaintedBlock, renderLog } from '../history/reconcile.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { ownsIapSlot, reconcileIap } from './iap.js';
import { turnInfo } from './metrics.js';
import { turnById } from './state.js';
import { renderTurnHtml } from './work-label.js';
import { chatLog } from '../ui/dom.js';
export { cancelTurnPaint, patchTurn, queueTurnPaint, updateBlock };

// Reconcile one activity block without replacing an unchanged paragraph,
// focused button, signed caption, selected range or an open detail node.
// Keys are scoped by the server turn, never by tool, label or contents.
function historyKey(n){
  if(n.nodeType!==1)return n.nodeName;
  const d=n.dataset;
  return n.localName+':'+(n.classList[0]||'')+':'+(d.step??d.group??d.iapId??d.fileSet??'');
}
function patchHistoryNode(node,next){
  if(node.nodeType!==1){
    if(node.nodeValue!==next.nodeValue)node.nodeValue=next.nodeValue;
    return;
  }
  if(node.hasAttribute('data-iap-id')&&ownsIapSlot(node))return;
  if(retainInboundFiles(node,next))return;
  if(node.classList.contains('tbody')&&node.closest('.private.open'))return;
  if(node.isEqualNode(next))return;
  for(const a of [...node.attributes])if(!next.hasAttribute(a.name))node.removeAttribute(a.name);
  for(const a of next.attributes)if(node.getAttribute(a.name)!==a.value)node.setAttribute(a.name,a.value);
  let cur=node.firstChild;
  for(const fresh of [...next.childNodes]){
    // Removing a delivered copy must not detach the following command,
    // its selection, or the live private body of the receipt itself.
    if(cur?.nextSibling&&historyKey(cur)!==historyKey(fresh)&&historyKey(cur.nextSibling)===historyKey(fresh)&&
       cur.nodeType===1&&cur.matches('.turn-answer,.iap-slot,.inbody')){
      const stale=cur;cur=cur.nextSibling;stale.remove();
    }
    if(cur&&historyKey(cur)===historyKey(fresh)){
      patchHistoryNode(cur,fresh);cur=cur.nextSibling;
    }else node.insertBefore(fresh,cur);
  }
  while(cur){const n=cur.nextSibling;cur.remove();cur=n}
}
function updateBlock(node,html){
  if(!html||paintedMarkup(node)===html)return;
  const tpl=document.createElement('template');
  tpl.innerHTML=html;
  const empty=!node.firstChild;
  patchHistoryNode(node,tpl.content.firstElementChild);
  invalidateBlock(node,empty!==!node.firstChild);
  rememberPaintedBlock(node,html);
}
// Only presentation may wait. Keep one dirty identity, not a queue of
// events, closures or private DOM. Starts/rebinds rebuild synchronously.
let dirtyTurn=null,turnFrame=null;
function cancelTurnPaint(){
  pauseTurnPaint();
  dirtyTurn=null;
}
function armTurnPaint(){
  if(!dirtyTurn||turnFrame!==null||gateLocked())return;
  turnFrame=requestAnimationFrame(()=>{
    turnFrame=null;
    if(gateLocked())return;
    const {t,scope,tokensOnly}=dirtyTurn;
    dirtyTurn=null;
    if(scope!==receiptScope||t.peer!==selectedPeer||turnById(t.peer,t.key)!==t)return;
    patchTurn(t,tokensOnly?'tokens':undefined);
  });
}
function queueTurnPaint(t,tokensOnly=false){
  if(t.peer!==selectedPeer)return;
  if(dirtyTurn?.t===t)dirtyTurn.tokensOnly&&=tokensOnly;
  else dirtyTurn={t,scope:receiptScope,tokensOnly};
  armTurnPaint();
}
// A suspended browser can pause rAF indefinitely. The ledger is already
// current; resume only for the same turn and verified family. Revocation,
// card teardown and the stream cursor never depend on this callback.
function pauseTurnPaint(){
  if(turnFrame!==null)cancelAnimationFrame(turnFrame);
  turnFrame=null;
}
window.addEventListener('gate-suspend',pauseTurnPaint);
window.addEventListener('gate-resume',armTurnPaint);
window.addEventListener('pagehide',pauseTurnPaint);
window.addEventListener('pageshow',armTurnPaint);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)armTurnPaint()});

function patchTurn(t,change) {
  if(t.peer!==selectedPeer)return;
  if(dirtyTurn?.t===t)cancelTurnPaint(); // explicit disclosure before the frame
  const blocks=blocksForTurn(t);
  const nodes=blocks.map(b=>chatLog.querySelector('.turn[data-block="'+CSS.escape(b.ref)+'"]'));
  if(nodes.some(n=>!n)||nodes.length!==chatLog.querySelectorAll('.turn[data-turn="'+CSS.escape(t.key)+'"]').length){
    renderLog(true);return;
  }
  if(change==='tokens'&&nodes.length){
    const clock=nodes.at(-1).querySelector('.tinfo');
    if(clock)clock.textContent=turnInfo(t,blocks.at(-1),true);
    return;
  }
  syncReading();
  blocks.forEach((b,i)=>updateBlock(nodes[i],renderTurnHtml(b)));
  reconcileIap();
  preserveReading();
}
