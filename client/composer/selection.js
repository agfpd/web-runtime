import { batchError } from '../attachments/staging.js';
import { hideMenu, invalidText } from './commands.js';
import { draftFiles, replaceQuote, showSendError } from './drafts.js';
import { quoteExcerpt, composeReply } from './quote.mjs';
import { cancelWait, hasConfirmation, updateSendState } from './send.js';
import { generation, selected } from './visit.js';
import { gateLocked } from '../connection/gate.js';
import { selectedPeer } from '../navigation/select.js';
import { $, chatLog, composerWrap } from '../ui/dom.js';
import { isRecording } from '../voice/record.js';
export { clearReplySelection };

// Observe the native selection. No intercepting long presses, context menus,
// drags or copies in a message. Only one readable reply is a source: not
// neighbouring messages, private tools, receipts, buttons or a parked view.
const replyAction=$('replySelection');
let replySelection=null,replyPress=null;
function clearReplySelection(){
  replySelection=replyPress=null;
  replyAction.hidden=true;
}
function canQuote(peer,epoch){
  return !!peer&&selected(peer,epoch)&&chatLog.dataset.peer===peer&&
    !document.hidden&&!gateLocked()&&!isRecording()&&!hasConfirmation();
}
function readSelection(){
  const sel=getSelection();
  if(!sel||sel.rangeCount!==1||sel.isCollapsed||!canQuote(selectedPeer,generation))return;
  const range=sel.getRangeAt(0);
  const node=range.commonAncestorContainer;
  const element=node.nodeType===1?node:node.parentElement;
  const source=element?.closest('.msg.in[data-row] > .mtext.md,.turn .tcomment.md');
  if(!source||!chatLog.contains(source)||element.closest('.md-toolbar'))return;
  const text=sel.toString();
  if(text.trim())return {peer:selectedPeer,epoch:generation,source,text,range};
}
function offerReply(){
  if(replyPress)return;
  const choice=readSelection();
  if(!choice)return clearReplySelection();
  replySelection=choice;
  const room=composerWrap.getBoundingClientRect().top-choice.range.getBoundingClientRect().bottom;
  replyAction.hidden=false;
  replyAction.classList.toggle('above',room<replyAction.offsetHeight+24);
}
document.addEventListener('selectionchange',offerReply);
for(const event of ['pagehide','gate-suspend','gate-local'])window.addEventListener(event,clearReplySelection);
document.addEventListener('visibilitychange',()=>{if(document.hidden)clearReplySelection()});

// WebKit may collapse the selection before dispatching click. Preserve just
// this activation, never quote on pointerdown or after a cancelled gesture.
replyAction.addEventListener('mousedown',e=>e.preventDefault());
replyAction.addEventListener('pointerdown',e=>{
  if(e.isTrusted&&e.isPrimary&&e.button===0&&replySelection)
    replyPress={id:e.pointerId,choice:readSelection()||replySelection};
});
window.addEventListener('pointercancel',e=>{
  if(replyPress?.id===e.pointerId){replyPress=null;offerReply()}
});
window.addEventListener('pointerup',e=>{
  const press=replyPress;
  if(press?.id===e.pointerId)setTimeout(()=>{
    if(replyPress===press){replyPress=null;offerReply()}
  },500);
});
function editQuote(quote){
  cancelWait('черновик изменён');
  hideMenu();
  replaceQuote(quote);
  const input=$('input');
  if($('sendError').dataset.validation==='yes'||quote){
    const error=batchError(draftFiles)||invalidText(composeReply(input.value,quote));
    if(error||$('sendError').dataset.validation==='yes')showSendError(error,true);
  }
  updateSendState();
  input.focus({preventScroll:true});
}
replyAction.addEventListener('click',e=>{
  if(!e.isTrusted)return;
  const choice=replyPress?.choice||readSelection();
  clearReplySelection();
  if(!choice||!canQuote(choice.peer,choice.epoch)||!chatLog.contains(choice.source))return;
  getSelection()?.removeAllRanges();
  editQuote(quoteExcerpt(choice.text));
});
$('clearQuote').addEventListener('click',e=>{
  if(e.isTrusted&&canQuote(selectedPeer,generation))editQuote('');
});
