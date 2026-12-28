function activeAttempt(peer) {
  const candidates=state.pending.filter(p=>p.peer===peer && p.status==='sending');
  return candidates.length===1 ? candidates[0].chatId : null;
}
function matches(m,p) {
  return m?.dir === 'out' && m.chatId === p.chatId && m.peer === p.peer;
}
function repaintAttempt(p) {
  savePending();
  if($('peers'))renderPeers();
  if (p.peer === state.selected && document.getElementById('log')) paintPending(!followTail);
}
function reconcilePending(m) {
  if (!m?.chatId || m.dir !== 'out') return false;
  const i = state.pending.findIndex(p=>matches(m,p));
  if (i < 0) return false;
  const size=photoSizes.get(state.pending[i]);
  if(size)photoSizes.set(m,size);
  if(mediaThumb()&&keepPreviews()&&!gateLocked()){
    for(const [index,file] of (state.pending[i].originalFiles||[]).entries()){
      const key=coverKey(m,index),blob=thumbnails.get(file);
      if(key&&blob)sentCovers.set(key,{blob,size:photoSizes.get(file)});
    }
    while(sentCovers.size>20)sentCovers.delete(sentCovers.keys().next().value);
  }
  closePending(state.pending[i]);
  discardAttempt(state.pending[i]);
  state.pending.splice(i,1);
  if($('peers'))renderPeers();
  savePending();
  return true;
}
function beginAttempt(peer,text,files) {
  if(vault?.blocked){
    showSendError('Not sent · device storage unavailable. Keep this draft.');
    return null;
  }
  if (!receiptScope || !crypto.randomUUID) {
    showSendError('Not sent · session not ready. Try again.');
    void bootstrap();
    return null;
  }
  const p = {peer,text,files:files.length,originalFiles:files,at:Date.now(),chatId:crypto.randomUUID(),status:'sending'};
  state.pending.push(p);
  if (!savePending()) {
    state.pending.pop();
    showSendError('Not sent · tab storage unavailable. Keep this draft.');
    return null;
  }
  renderPeers();
  return p;
}
function setVerdict(p,body) {
  if (!state.pending.includes(p) || body?.peer !== p.peer || body.chatId !== p.chatId) return false;
  if (body.status === 'rejected') {
    if(body.ok===false&&body.error==='subagent-view'){
      const message='После просмотра помощника в терминале не удалось подтвердить основной чат. Сообщение не отправлено.'+
        ' Дождитесь завершения работы и пустой очереди. В терминале Codex выполните /exit, дождитесь закрытия и подключитесь: iapeer attach '+p.peer+' codex';
      const files=p.originalFiles||[];
      for(const f of files){
        const j=jobs.get(f);
        if(j){j.submitted=false;j.status='paused'}
      }
      closePending(p);
      discardAttempt(p);
      state.pending.splice(state.pending.indexOf(p),1);
      savePending();renderPeers();paintPending(false);
      recoverDraft(p.peer,p.text,files,message);
      return true;
    }
    if(p.peer===state.selected && p.text.trimStart().startsWith('/'))loadCommands(p.peer);
    p.status='rejected';
    if(vault)sealAttempt(p,true).catch(storageWarning);
    p.reason=typeof body.error==='string' ? body.error : '';
  } else if (['delivered','recorded'].includes(body.status) && Number.isSafeInteger(body.messageId)) {
    p.status=body.status;p.reason='';
  } else return false;
  closePending(p);
  repaintAttempt(p);
  return true;
}
// Visibility is not an access signal. Only a paired gate which keeps
// enforcing the existing session may opt into an uninterrupted hidden tab.
// Neither a cold load, local mode nor a legacy overlay gains this behaviour.
