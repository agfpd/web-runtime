import { batchError, prepareFiles } from '../attachments/staging.js';
import { invalidText, loadCommands, menuKey, pinTypedAlias, showCommands } from './commands.js';
import { draftFiles, draftQuote, showSendError } from './drafts.js';
import { composeReply } from './quote.mjs';
import { cancelWait, sendCurrent, updateSendState } from './send.js';
import { generation } from './visit.js';
import { gateLocked, localOnly } from '../connection/gate.js';
import { selectedPeer } from '../navigation/select.js';
import { $, touchScreen } from '../ui/dom.js';
import { noteSendTap } from '../voice/record.js';
export { addFiles, autosize };

$('sendBtn').addEventListener('click',()=>{noteSendTap();sendCurrent()});
function autosize() {
  const input = $('input');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  // Native caret reveal need not include the rounded bottom padding.
  // Keep that padding only when typing at the end, never while editing above.
  if(document.activeElement===input&&input.selectionStart===input.value.length)
    input.scrollTop=input.scrollHeight;
}

$('input').addEventListener('input', () => {
  cancelWait('черновик изменён');
  autosize(); updateSendState();
  if(gateLocked())return;
  pinTypedAlias();showCommands();
  if(!draftQuote&&$('input').value.trim()==='/')loadCommands(selectedPeer);
  if ($('sendError').dataset.validation==='yes') showSendError(batchError(draftFiles)||invalidText(composeReply($('input').value,draftQuote)),true);
});
$('input').addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;
  if(localOnly()){if(e.key==='Enter'&&!e.shiftKey)e.preventDefault();return}
  if(menuKey(e)){e.preventDefault();return}
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if(!e.repeat)sendCurrent(); }
});
$('input').addEventListener('paste',e=>{
  if(e.clipboardData?.files.length){e.preventDefault();addFiles(e.clipboardData.files)}
});
function addFiles(files){
  return prepareFiles(Array.from(files),selectedPeer,generation);
}
// Keep the first short touch out of native focus-and-reveal. The browser
// owns every later caret hit, drag, long press and hardware keyboard focus.
if(touchScreen){
  const field=$('input');
  let tap,raisedWidth=0,retained=false,afterClick=false;
  const reset=()=>{tap=null;afterClick=false};
  const clear=()=>{reset();raisedWidth=0;retained=false};
  field.addEventListener('blur',clear);
  field.addEventListener('input',()=>{reset();retained=false});
  // Full height after a keyboard-sized inset, same width and same focus.
  // Don't infer dismissal just from focus, a timer or a hardware keyboard.
  window.visualViewport?.addEventListener('resize',()=>{
    const vv=visualViewport;
    if(document.activeElement!==field||vv.scale!==1||document.hidden||gateLocked())return clear();
    const inset=document.documentElement.clientHeight-vv.height;
    if(inset>100){raisedWidth=vv.width;retained=false}
    else if(raisedWidth&&Math.abs(inset)<=1&&vv.offsetTop===0){
      retained=Math.abs(raisedWidth-vv.width)<1;raisedWidth=0;
    }
  });
  function toEnd(){
    field.setSelectionRange(field.value.length,field.value.length);
    field.scrollTop=field.scrollHeight;
  }
  field.addEventListener('click',e=>{
    if(afterClick&&e.isTrusted&&document.activeElement===field&&!gateLocked())toEnd();
    reset();
  });
  field.addEventListener('touchstart',e=>{
    reset();
    const resume=retained;retained=false;
    if(e.touches.length!==1||(!resume&&document.activeElement===field)||field.disabled||
       document.documentElement.classList.contains('keyboard')||window.visualViewport?.scale!==1)return;
    const t=e.touches[0];
    tap={x:t.clientX,y:t.clientY,id:t.identifier,time:e.timeStamp,epoch:generation,resume};
  },{passive:true});
  field.addEventListener('touchmove',e=>{
    if(tap&&(e.touches.length!==1||Math.hypot(e.touches[0].clientX-tap.x,e.touches[0].clientY-tap.y)>8))reset();
  },{passive:true});
  field.addEventListener('touchcancel',reset);
  field.addEventListener('touchend',e=>{
    const a=tap,t=e.changedTouches[0];reset();
    if(!a||!t||t.identifier!==a.id||e.touches.length||!e.cancelable||e.defaultPrevented||
       e.timeStamp-a.time>320||Math.hypot(t.clientX-a.x,t.clientY-a.y)>8||
       a.epoch!==generation||document.hidden||gateLocked()||field.disabled)return;
    // With retained focus let the native gesture reopen the keyboard.
    if(document.activeElement===field){afterClick=a.resume;return}
    e.preventDefault();
    field.focus({preventScroll:true});
    toEnd();
  },{passive:false});
  window.addEventListener('gate-suspend',clear);
}
