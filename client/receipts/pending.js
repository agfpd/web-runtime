import { isStagedVideo, photoSizeOf } from '../attachments/staging.js';
import { draftFiles, recoverDraft, rememberComposer, showSendError } from '../composer/drafts.js';
import { generation, selected } from '../composer/visit.js';
import { gateLocked } from '../connection/gate.js';
import { esc, mdLiteral } from '../dialog/markdown.mjs';
import { fmtTs, renderMessage } from '../dialog/messages.js';
import { renderPeers } from '../fleet/directory.js';
import { renderLog } from '../history/reconcile.js';
import { present } from '../navigation/screens.js';
import { selectedPeer } from '../navigation/select.js';
import { checkAttempt } from './probe.js';
import { dismissAttempt, dropAttempt, hasAttempt, pendingById, pendingFor } from './queue.js';
import { repaintAttempt } from './reconcile.js';
import { cancelUpload, uploadActive } from './submit.js';
import { discardAttempt, discardSavedCard, savePending } from './vault.js';
import { $, chatLog } from '../ui/dom.js';
import { isRecording } from '../voice/record.js';
export { clearPendingAction, closePending, pendingMarkup, pendingRow, removeCard, uploadControl };

// Dismiss affects only this local UUID. It cannot cancel a request. A real
// history/SSE/HTTP row may still arrive after this card has disappeared.
let pendingAction=null;
function clearPendingAction(){pendingAction=null}
function closePending(p){
  if(!pendingAction || (p && p!==pendingAction.p))return;
  pendingAction=null;
  $('pendingDialog')?.close();
}
function removeCard(p){
  if(!hasAttempt(p))return;
  closePending(p);
  if(!dismissAttempt(p,savePending)){
    showSendError('Could not remove this card · storage unavailable');
    return;
  }
  if($('peers'))renderPeers();
  if(selectedPeer===p.peer && $('log'))renderLog(true);
}
function askPending(p,dismiss){
  if(gateLocked() || document.hidden || p.status!=='unknown' || pendingAction)return;
  const missing=p.files && !p.originalFiles;
  const action=dismiss?'Dismiss local card':'Copy to draft';
  $('pendingTitle').textContent=action+' · '+p.peer;
  $('pendingNote').textContent='Delivery is unknown. This does not cancel the original request. Sending again may duplicate it. '+
    (dismiss?'Remove just this saved card from this browser? Its local copy will be lost.':
      'Nothing will be sent. The card stays here. If you already have a draft, use Swap draft to switch.')+
    (missing?' Attachment not stored. Select it again if needed.':'');
  $('pendingConfirm').textContent=action;
  pendingAction={p,dismiss,epoch:generation};
  present($('pendingDialog'));
  $('pendingCancel').focus();
}
$('pendingCancel').onclick=()=>closePending();
$('pendingDialog').oncancel=()=>{pendingAction=null};
$('pendingConfirm').onclick=e=>{
  const job=pendingAction;
  closePending();
  if(!job || !e.isTrusted || gateLocked() || document.hidden)return;
  const {p,dismiss,epoch}=job;
  if(!hasAttempt(p)||p.status!=='unknown'||!selected(p.peer,epoch))return;
  if(dismiss){
    try{discardSavedCard(p)}
    catch{showSendError('Could not remove this card · storage unavailable');return}
    removeCard(p);
  }else{
    if(isRecording()){showSendError('Finish editing before copying');return}
    rememberComposer();
    recoverDraft(p.peer,p.text,[...(p.originalFiles||[])],
      'Delivery unknown · sending again may duplicate it.'+(p.files&&!p.originalFiles?' Select the attachment again.':''));
  }
};
function pendingRow(p){
  if(p.peer===selectedPeer)return chatLog.querySelector('.optimistic[data-chat-id="'+CSS.escape(p.chatId)+'"]');
}
function pendingMarkup(peer){
  return pendingFor(peer).map(renderPending).join('');
}
function uploadControl(p){
  if(!uploadActive(p))return '';
  if(!p.originalFiles?.some(f=>photoSizeOf(f)||isStagedVideo(f)))
    return '<button type="button" class="cancel-upload">Cancel upload <span class="upload-progress"></span></button>';
  return '<button type="button" class="cancel-upload photo-remove" aria-label="Cancel upload">'+
    '<span class="upload-progress photo-progress" role="progressbar" aria-label="Uploading" aria-valuenow="'+(p.progress||0)+
    '" style="--sent:'+(p.progress||0)+'%"></span><span class="cross" aria-hidden="true">✕</span></button>';
}
function renderPending(p) {
  if((p.status==='sending'||p.status==='delivered')&&(!p.files||p.originalFiles)){
    return renderMessage({dir:'out',ts:p.at,text:p.text,peer:p.peer},false,p,selectedPeer);
  }
  const label={sending:'✓',unknown:'? Delivery unknown · not resent',rejected:'! Not sent',recorded:'Command recorded',delivered:'✓✓'}[p.status];
  const stamp=p.at ? esc(fmtTs(p.at))+' ' : '';
  const button=uploadActive(p)?'<button type="button" class="cancel-upload">Cancel upload</button>':p.status==='unknown' ? '<span role="status" class="check-result">'+esc(p.checking?'Checking…':p.checkResult||'')+'</span><button type="button" class="check-send"'+(p.checking?' disabled>Checking…':'>Check status')+'</button> '+
      (p.text || p.originalFiles?.length ? '<button type="button" class="copy-send">Copy to draft</button> ' : '')+
      '<button type="button" class="dismiss-send">Dismiss</button>'
    : p.status==='rejected' ? '<button type="button" class="edit-send">Edit draft</button>' : '';
  const help=p.status==='unknown'?'No confirmation. It may still arrive. Sending again could duplicate it.':p.status==='rejected'?'This attempt was rejected. Edit the draft to make a new attempt.':'';
  const badge=help?'<button type="button" class="pending-status">'+label+'</button><span hidden class="status-help">'+help+'</span>':label;
  return '<div class="msg out pending receipt-issue '+p.status+'" data-chat-id="'+esc(p.chatId)+'"><span class="mtext">'+mdLiteral(p.text)+'</span>'+
    '<span class="mmeta">'+(p.files ? p.files+' file(s) · '+(!p.originalFiles?'Attachment not stored; reselect if needed · ':''):'')+stamp+badge+(uploadActive(p)?' · <span class="upload-progress">'+esc(p.reason)+'</span>':p.reason?' · '+esc(p.reason):'')+'</span>'+button+'</div>';
}
$('log').addEventListener('click',e=>{
  const card=e.target.closest('.pending[data-chat-id]');
  if (!card) return;
  const p=pendingById(card.dataset.chatId,selectedPeer);
  if (!p) return;
  if(e.isTrusted&&e.target.closest('.cancel-upload'))cancelUpload(p);
  if(e.target.closest('.pending-status')){
    const explanation=card.querySelector('.status-help');
    explanation.hidden=!explanation.hidden;return;
  }
  if (e.target.closest('.check-send')) checkAttempt(p);
  if (e.target.closest('.copy-send')) askPending(p,false);
  if (e.target.closest('.dismiss-send')) askPending(p,true);
  if (e.target.closest('.edit-send') && p.status==='rejected') {
    if ($('input').value || draftFiles.length) { showSendError('Keep your current draft first'); return; }
    discardAttempt(p);
    dropAttempt(p);
    renderPeers();
    repaintAttempt(p);
    rememberComposer();
    recoverDraft(p.peer,p.text,p.originalFiles||[],p.files&&!p.originalFiles?'Reattach files':'');
  }
});
