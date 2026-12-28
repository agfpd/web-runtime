function closePending(p){
  if(!pendingAction || (p && p!==pendingAction.p))return;
  pendingAction=null;
  $('pendingDialog')?.close();
}
function removeCard(p){
  const index=state.pending.indexOf(p);
  if(index<0)return;
  closePending(p);
  state.pending.splice(index,1);
  if(!savePending()){
    state.pending.splice(index,0,p);
    showSendError('Could not remove this card · storage unavailable');
    return;
  }
  if($('peers'))renderPeers();
  if(state.selected===p.peer && $('log'))renderLog(true);
}
window.addEventListener('storage',e=>{
  if(!vault || vault.blocked || e.newValue!==null || !e.key?.startsWith(vault.prefix))return;
  const p=state.pending.find(row=>vault.prefix+row.chatId===e.key);
  if(p && !localStorage.getItem(e.key))removeCard(p);
});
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
  if(!state.pending.includes(p)||p.status!=='unknown'||!selected(p.peer,epoch))return;
  if(dismiss){
    if(vault){
      try{
        if(vault.blocked)throw Error();
        const legacy=JSON.parse(sessionStorage.getItem(pendingKey));
        if(legacy?.scope===receiptScope && Array.isArray(legacy.rows)){
          legacy.rows=legacy.rows.filter(row=>row.chatId!==p.chatId);
          sessionStorage.setItem(pendingKey,JSON.stringify(legacy));
        }
        localStorage.removeItem(vault.prefix+p.chatId);
      }catch{showSendError('Could not remove this card · storage unavailable');return}
    }
    removeCard(p);
  }else{
    if(checking || recording){showSendError('Finish editing before copying');return}
    rememberComposer();
    recoverDraft(p.peer,p.text,[...(p.originalFiles||[])],
      'Delivery unknown · sending again may duplicate it.'+(p.files&&!p.originalFiles?' Select the attachment again.':''));
  }
};
function pendingRow(p){
  if(p.peer===state.selected)return chatLog.querySelector('.optimistic[data-chat-id="'+CSS.escape(p.chatId)+'"]');
}
function uploadControl(p){
  if(!staged.has(p))return '';
  if(!p.originalFiles?.some(f=>photoSizes.has(f)||jobs.get(f)?.video))
    return '<button type="button" class="cancel-upload">Cancel upload <span class="upload-progress"></span></button>';
  return '<button type="button" class="cancel-upload photo-remove" aria-label="Cancel upload">'+
    '<span class="upload-progress photo-progress" role="progressbar" aria-label="Uploading" aria-valuenow="'+(p.progress||0)+
    '" style="--sent:'+(p.progress||0)+'%"></span><span class="cross" aria-hidden="true">✕</span></button>';
}
function renderPending(p) {
  if((p.status==='sending'||p.status==='delivered')&&(!p.files||p.originalFiles)){
    return renderMessage({dir:'out',ts:p.at,text:p.text,peer:p.peer},false,p);
  }
  const label={sending:'✓',unknown:'? Delivery unknown · not resent',rejected:'! Not sent',recorded:'Command recorded',delivered:'✓✓'}[p.status];
  const stamp=p.at ? esc(fmtTs(p.at))+' ' : '';
  const button=staged.has(p)?'<button type="button" class="cancel-upload">Cancel upload</button>':p.status==='unknown' ? '<span role="status" class="check-result">'+esc(p.checking?'Checking…':p.checkResult||'')+'</span><button type="button" class="check-send"'+(p.checking?' disabled>Checking…':'>Check status')+'</button> '+
      (p.text || p.originalFiles?.length ? '<button type="button" class="copy-send">Copy to draft</button> ' : '')+
      '<button type="button" class="dismiss-send">Dismiss</button>'
    : p.status==='rejected' ? '<button type="button" class="edit-send">Edit draft</button>' : '';
  const help=p.status==='unknown'?'No confirmation. It may still arrive. Sending again could duplicate it.':p.status==='rejected'?'This attempt was rejected. Edit the draft to make a new attempt.':'';
  const badge=help?'<button type="button" class="pending-status">'+label+'</button><span hidden class="status-help">'+help+'</span>':label;
  return '<div class="msg out pending receipt-issue '+p.status+'" data-chat-id="'+esc(p.chatId)+'"><span class="mtext">'+mdLiteral(p.text)+'</span>'+
    '<span class="mmeta">'+(p.files ? p.files+' file(s) · '+(!p.originalFiles?'Attachment not stored; reselect if needed · ':''):'')+stamp+badge+(staged.has(p)?' · <span class="upload-progress">'+esc(p.reason)+'</span>':p.reason?' · '+esc(p.reason):'')+'</span>'+button+'</div>';
}
$('log').addEventListener('click',e=>{
  const card=e.target.closest('.pending[data-chat-id]');
  if (!card) return;
  const p=state.pending.find(x=>x.peer===state.selected && x.chatId===card.dataset.chatId);
  if (!p) return;
  if(e.isTrusted&&e.target.closest('.cancel-upload'))staged.get(p)?.abort();
  if(e.target.closest('.pending-status')){
    const explanation=card.querySelector('.status-help');
    explanation.hidden=!explanation.hidden;return;
  }
  if (e.target.closest('.check-send')) checkAttempt(p);
  if (e.target.closest('.copy-send')) askPending(p,false);
  if (e.target.closest('.dismiss-send')) askPending(p,true);
  if (e.target.closest('.edit-send') && p.status==='rejected') {
    if ($('input').value || state.pendingFiles.length) { showSendError('Keep your current draft first'); return; }
    discardAttempt(p);
    state.pending.splice(state.pending.indexOf(p),1);
    renderPeers();
    repaintAttempt(p);
    rememberComposer();
    recoverDraft(p.peer,p.text,p.originalFiles||[],p.files&&!p.originalFiles?'Reattach files':'');
  }
});
