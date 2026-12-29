import { bootstrap } from '../app/bootstrap.js';
import { copyPhotoSize, pauseSubmittedFiles } from '../attachments/staging.js';
import { loadCommands } from '../composer/commands.js';
import { recoverAttempt, showSendError } from '../composer/drafts.js';
import { renderPeers } from '../fleet/directory.js';
import { followTail } from '../history/position.js';
import { selectedPeer } from '../navigation/select.js';
import { closePending } from './pending.js';
import { dropAttempt, hasAttempt, pendingById, queueAttempt } from './queue.js';
import { paintPending, rememberSentCovers } from './tail.js';
import { discardAttempt, hasVault, receiptScope, savePending, sealAttempt, storageWarning, vaultBlocked } from './vault.js';
import { $ } from '../ui/dom.js';
export { beginAttempt, matches, reconcilePending, repaintAttempt, setVerdict };

function matches(m,p) {
  return m?.dir === 'out' && m.chatId === p.chatId && m.peer === p.peer;
}
function repaintAttempt(p) {
  savePending();
  if($('peers'))renderPeers();
  if (p.peer === selectedPeer && document.getElementById('log')) paintPending(!followTail);
}
function reconcilePending(m) {
  if (!m?.chatId || m.dir !== 'out') return false;
  const p=pendingById(m.chatId,m.peer);
  if(!p||!matches(m,p))return false;
  copyPhotoSize(p,m);
  rememberSentCovers(p,m);
  closePending(p);
  discardAttempt(p);
  dropAttempt(p);
  if($('peers'))renderPeers();
  savePending();
  return true;
}
function beginAttempt(peer,text,files,quoted=false) {
  if(vaultBlocked()){
    showSendError('Not sent · device storage unavailable. Keep this draft.');
    return null;
  }
  if (!receiptScope || !crypto.randomUUID) {
    showSendError('Not sent · session not ready. Try again.');
    void bootstrap();
    return null;
  }
  const p = {peer,text,quoted,files:files.length,originalFiles:files,at:Date.now(),chatId:crypto.randomUUID(),status:'sending'};
  queueAttempt(p);
  if (!savePending()) {
    dropAttempt(p);
    showSendError('Not sent · tab storage unavailable. Keep this draft.');
    return null;
  }
  renderPeers();
  return p;
}
function setVerdict(p,body) {
  if (!hasAttempt(p) || body?.peer !== p.peer || body.chatId !== p.chatId) return false;
  if (body.status === 'rejected') {
    if(body.ok===false&&body.error==='subagent-view'){
      const message='После просмотра помощника в терминале не удалось подтвердить основной чат. Сообщение не отправлено.'+
        ' Дождитесь завершения работы и пустой очереди. В терминале Codex выполните /exit, дождитесь закрытия и подключитесь: iapeer attach '+p.peer+' codex';
      const files=p.originalFiles||[];
      pauseSubmittedFiles(files);
      closePending(p);
      discardAttempt(p);
      dropAttempt(p);
      savePending();renderPeers();paintPending(false);
      recoverAttempt(p,files,message);
      return true;
    }
    if(p.peer===selectedPeer && p.text.trimStart().startsWith('/'))loadCommands(p.peer);
    p.status='rejected';
    if(hasVault())sealAttempt(p,true).catch(storageWarning);
    p.reason=typeof body.error==='string' ? body.error : '';
  } else if (['delivered','recorded'].includes(body.status) && Number.isSafeInteger(body.messageId)) {
    p.status=body.status;p.reason='';
  } else return false;
  closePending(p);
  repaintAttempt(p);
  return true;
}
