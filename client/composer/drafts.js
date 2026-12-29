import { renderChips } from '../attachments/chips.js';
import { checkPhotos, forgetPhoto } from '../attachments/staging.js';
import { autosize } from './input.js';
import { receiptDraft } from './quote.mjs';
import { cancelWait, updateSendState } from './send.js';
import { rememberReading } from '../history/position.js';
import { selectedPeer } from '../navigation/select.js';
import { $ } from '../ui/dom.js';
export { discardDraftPhotos, draftFiles, draftQuote, hasDraft, recoverAttempt, recoverDraft, rememberComposer, removeDraftFile, replaceDraftFiles, replaceQuote, restoreComposer, retrySendNotice, showSendError };

// Session memory only: never copy console drafts to persistent web storage.
const drafts = new Map();
const unsent = new Map();
let draftQuote='';
function replaceQuote(quote){
  draftQuote=quote;
  $('quoteText').textContent=quote;
  $('quoteText').scrollTop=0;
  $('quoteDraft').hidden=!quote;
  if(quote)$('input').setAttribute('aria-describedby','quoteText');
  else $('input').removeAttribute('aria-describedby');
}
function hasDraft(){
  return !!($('input').value||draftQuote||draftFiles.length);
}
// A send captures one immutable batch. Replacing (even with the same
// files) invalidates a deferred send without disturbing saved drafts.
let draftFiles=Object.freeze([]);
function replaceDraftFiles(files){
  draftFiles=Object.freeze(files);
}
function removeDraftFile(index){
  const saved=drafts.get(selectedPeer);
  const active=saved?.files===draftFiles;
  replaceDraftFiles(draftFiles.filter((_,i)=>i!==index));
  if(active)saved.files=draftFiles;
}
function discardDraftPhotos(){
  for(const d of drafts.values())for(const f of d.files)forgetPhoto(f);
  for(const f of draftFiles)forgetPhoto(f);
}
const retrySendNotice='Не отправлено. Нажмите отправить ещё раз';
function showSendError(text,validation=false) {
  const el = $('sendError');
  // A ready attachment is not a delivery receipt. Background validation
  // must neither clear this notice nor repeat its live announcement.
  if(validation&&!text&&(el.dataset.reason?.startsWith('Не отправлено: ')||
      draftFiles.length&&el.dataset.reason===retrySendNotice))return;
  el.dataset.validation=validation?'yes':'no';
  el.dataset.reason = text || '';
  el.textContent = text || '';
  el.style.display = text ? 'block' : 'none';
  showRecovery();
}
function recoverAttempt(p,files,reason){
  const {text,quote}=receiptDraft(p);
  recoverDraft(p.peer,text,files,reason,quote);
}
function recoverDraft(peer, text, files, reason, quote='') {
  // Edits since the send are still in the field, not in the saved map.
  if(selectedPeer===peer)rememberComposer();
  const d = drafts.get(peer) || { text: '', files: [] };
  if (!d.text && !d.quote && !d.files.length) {
    Object.assign(d, { text, quote, files, start: text.length, end: text.length });
  } else {
    // Never splice a failed command or attachments into a newer draft.
    if (!unsent.has(peer)) unsent.set(peer, []);
    unsent.get(peer).push({ text, quote, files, error: reason });
  }
  d.error = reason;
  drafts.set(peer, d);
  if (selectedPeer === peer) {
    if (!hasDraft()) restoreComposer(peer);
    else showSendError(reason);
    updateSendState();
  }
}
function showRecovery() {
  const peer = selectedPeer;
  const queue = unsent.get(peer);
  if (!queue?.length) return;
  const button = document.createElement('button');
  button.textContent = 'Swap draft · ' + queue.length + ' saved';
  button.onclick = () => {
    cancelWait('черновик изменён');
    const d = queue.shift();
    if (hasDraft()) queue.push({ text: $('input').value, quote:draftQuote, files: draftFiles, error: $('sendError').dataset.reason });
    drafts.set(peer, d);
    restoreComposer(peer);
    updateSendState();
  };
  $('sendError').style.display = 'block';
  $('sendError').append(button);
}
function rememberComposer() {
  if (!selectedPeer) return;
  const input = $('input');
  rememberReading(selectedPeer);
  drafts.set(selectedPeer, { text: input.value, quote:draftQuote, files: draftFiles, error: $('sendError').dataset.reason,
    start: input.selectionStart, end: input.selectionEnd });
}
function restoreComposer(name) {
  const d = drafts.get(name);
  const input = $('input');
  input.value = d?.text || '';
  replaceQuote(d?.quote||'');
  replaceDraftFiles(d?.files || []);
  showSendError(d?.error);
  renderChips();
  if(draftFiles.length)checkPhotos();
  autosize();
  if (d?.start != null) input.setSelectionRange(d.start, d.end);
}
