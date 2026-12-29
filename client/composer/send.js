import { renderChips } from '../attachments/chips.js';
import { batchError, blockedBatch, canWait, draftPayload, markSubmitted, pausedFile, releaseSubmitted } from '../attachments/staging.js';
import { bindCommand, commandEffect, commandRoute, hideMenu, invalidText } from './commands.js';
import { draftFiles, draftQuote, rememberComposer, replaceDraftFiles, replaceQuote, showSendError } from './drafts.js';
import { autosize } from './input.js';
import { composeReply } from './quote.mjs';
import { generation, selected } from './visit.js';
import { gateLocked, localOnly } from '../connection/gate.js';
import { full, ownerHeaders } from '../connection/profile.js';
import { present } from '../navigation/screens.js';
import { selectedPeer } from '../navigation/select.js';
import { beginAttempt } from '../receipts/reconcile.js';
import { submitAttempt } from '../receipts/submit.js';
import { showOwnAttempt } from '../receipts/tail.js';
import { receiptScope } from '../receipts/vault.js';
import { $ } from '../ui/dom.js';
import { isRecording } from '../voice/record.js';
export { advanceWait, cancelWait, clearConfirmation, hasConfirmation, revalidateConfirmation, sendCurrent, updateSendState };

// This is one explicit send, not a persistent outbox or a retry of a POST.
// Keep its exact draft visible until the stage is ready. Neither an edit,
// changing chats nor unlocking a new session can authorize a later send.
let waitingDraft=null;
function clearWait(){
  clearTimeout(waitingDraft.timer);
  waitingDraft=null;
  $('waitSend').hidden=true;
}
function cancelWait(why){
  if(!waitingDraft)return;
  clearWait();
  showSendError('Не отправлено: '+why);
  updateSendState();
}
function advanceWait(){
  const job=waitingDraft;
  if(!job)return;
  if(!selected(job.peer,job.epoch)||job.family!==receiptScope||gateLocked()||
      (!full&&window.gateVerifiedFamily&&window.gateVerifiedFamily!==job.family)||
      navigator.onLine===false||Date.now()>=job.deadline)return cancelWait('связь прервана');
  if(job.files!==draftFiles||job.original!==$('input').value||job.quote!==draftQuote||
      job.items.length!==job.files.length||job.items.some((f,i)=>f!==job.files[i]))return cancelWait('черновик изменён');
  // A short background without a Gate suspension only pauses the stage.
  // Wait for checkPhotos() to verify all offsets in the foreground.
  if(document.hidden||pausedFile(job.files))return;
  if(!canWait())return cancelWait(batchError(job.files)||'загрузка прервана');
  if(blockedBatch())return;
  clearWait();
  dispatchDraft(job);
  updateSendState();
}
$('cancelWait').onclick=()=>cancelWait('отменено');
for(const event of ['gate-suspend','gate-local','pagehide','offline'])
  window.addEventListener(event,()=>cancelWait('связь прервана'));
document.addEventListener('visibilitychange',()=>{if(!document.hidden)advanceWait()});
function sendCurrent() {
  const peer=selectedPeer;
  if(!peer || gateLocked() || document.hidden || isRecording() || confirmation || waitingDraft) return;
  const original=$('input').value, quote=draftQuote;
  if (!original.trim() && !draftFiles.length) return;
  const text=composeReply(original,quote);
  if(blockedBatch()&&!canWait())return;
  const error=invalidText(text);
  if(error){showSendError(error,true);return}
  if(!selected(peer,generation)){showSendError('Select the recipient again');return}
  hideMenu();
  const job={peer,original,quote,epoch:generation,files:draftFiles};
  if(blockedBatch()){
    if(navigator.onLine===false){showSendError('Не отправлено: нет сети');return}
    const ttl=1800000;
    waitingDraft={...job,items:[...job.files],family:receiptScope,deadline:Date.now()+ttl,
      timer:setTimeout(()=>cancelWait('истёк срок ожидания'),ttl)};
    showSendError('');
    $('waitSend').hidden=false;
    updateSendState();
    return;
  }
  const effect=commandEffect(text);
  if(effect){
    confirmation={...job,route:commandRoute(peer)};
    $('confirmPeer').textContent=peer+' · '+text;
    $('confirmEffect').textContent=effect;
    present($('confirmControl'));
    $('cancelControl').focus();
    return;
  }
  dispatchDraft(job);
}
function dispatchDraft({peer,original,quote,epoch,files,route},confirmed=false){
  const text=composeReply(original,quote);
  if(confirmed&&route!==commandRoute(peer))return;
  if(!selected(peer,epoch)||gateLocked()||isRecording()||$('input').value!==original||draftFiles!==files||draftQuote!==quote||
     invalidText(text)||!!commandEffect(text)!==confirmed)return;
  const headers=ownerHeaders(peer);
  if(blockedBatch())return;
  const payload=draftPayload(peer,text,files,headers);
  if(!payload)return;
  const {body,originalFiles,photos}=payload;
  const pending=beginAttempt(peer,text,files,!!quote);
  if(!pending)return;
  markSubmitted(photos,pending);
  bindCommand(headers,peer,text,files);
  if(confirmed&&!full)headers['X-Confirm-Control']=peer+':'+text.slice(1).split(' ')[0]+':'+pending.chatId;
  showSendError('');
  $('input').value='';replaceDraftFiles([]);replaceQuote('');
  renderChips();autosize();updateSendState();showOwnAttempt(pending);rememberComposer();
  return submitAttempt(pending,{method:'POST',headers,body},{originalFiles}).finally(()=>releaseSubmitted(photos));
}
let confirmation=null;
function hasConfirmation(){return !!confirmation}
function clearConfirmation(){confirmation=null}
function revalidateConfirmation(){
  if(confirmation&&confirmation.route!==commandRoute(confirmation.peer)){
    clearConfirmation();
    $('confirmControl').close();
    showSendError('Runtime changed. Check the chat and confirm again.');
  }
}
$('confirmControl').oncancel=clearConfirmation;
$('cancelControl').onclick=()=>{confirmation=null;$('confirmControl').close()};
$('approveControl').onclick=e=>{
  if(!confirmation||!e.isTrusted)return;
  const job=confirmation;
  confirmation=null;$('confirmControl').close();
  dispatchDraft(job,true);
};
function updateSendState(){
  const hasContent=!!$('input').value.trim()||draftFiles.length>0;
  $('composer').classList.toggle('has-content',hasContent);
  const ready=!localOnly()&&!!selectedPeer&&!isRecording()&&!waitingDraft&&hasContent&&canWait();
  $('sendBtn').disabled=!ready;
  $('sendBtn').classList.toggle('ready',ready);
  $('attachBtn').disabled=localOnly()||!selectedPeer||isRecording();
  $('cmdBtn').disabled=$('attachBtn').disabled||draftFiles.length>0||!!draftQuote;
  $('micBtn').disabled=$('attachBtn').disabled||draftFiles.length>0;
  $('clearQuote').disabled=isRecording();
}
