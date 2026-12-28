// Session memory only: never copy console drafts to persistent web storage.
const drafts = new Map();
const unsent = new Map();
function recoverDraft(peer, text, files, reason) {
  const d = drafts.get(peer) || { text: '', files: [] };
  if (!d.text && !d.files.length) {
    Object.assign(d, { text, files, start: text.length, end: text.length });
  } else {
    // Never splice a failed command or attachments into a newer draft.
    if (!unsent.has(peer)) unsent.set(peer, []);
    unsent.get(peer).push({ text, files, error: reason });
  }
  d.error = reason;
  drafts.set(peer, d);
  if (state.selected === peer) {
    if (!$('input').value && !state.pendingFiles.length) restoreComposer(peer);
    else showSendError(reason);
    updateSendState();
  }
}
function showRecovery() {
  const peer = state.selected;
  const queue = unsent.get(peer);
  if (!queue?.length) return;
  const button = document.createElement('button');
  button.textContent = 'Swap draft · ' + queue.length + ' saved';
  button.onclick = () => {
    cancelWait('черновик изменён');
    const d = queue.shift();
    if ($('input').value || state.pendingFiles.length) queue.push({ text: $('input').value, files: state.pendingFiles, error: $('sendError').dataset.reason });
    drafts.set(peer, d);
    restoreComposer(peer);
    updateSendState();
  };
  $('sendError').style.display = 'block';
  $('sendError').append(button);
}
function rememberComposer() {
  if (!state.selected) return;
  const input = $('input');
  syncReading();
  drafts.set(state.selected, { anchor:readingAnchor, text: input.value, files: state.pendingFiles, error: $('sendError').dataset.reason,
    start: input.selectionStart, end: input.selectionEnd, top: $('log').scrollTop, tail: followTail });
}
function restoreComposer(name) {
  const d = drafts.get(name);
  const input = $('input');
  input.value = d?.text || '';
  state.pendingFiles = d?.files || [];
  showSendError(d?.error);
  renderChips();
  if(state.pendingFiles.length)checkPhotos();
  autosize();
  if (d?.start != null) input.setSelectionRange(d.start, d.end);
}
