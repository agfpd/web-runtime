import { resetBackground } from '../app/bootstrap.js';
import { stopDownload } from '../attachments/download.js';
import { closeDraftPhoto } from '../attachments/draft-viewer.js';
import { clearConfirmation } from '../composer/send.js';
import { continuousTab, gateLocked } from './gate.js';
import { full } from './profile.js';
import { cancelPress } from '../history/position.js';
import { loadNotices, suspendNotices } from '../notices/notices.js';
import { closePending } from '../receipts/pending.js';
import { checkPending } from '../receipts/probe.js';
import { receiptScope } from '../receipts/vault.js';
import { applyMode } from '../turns/details.js';
import { $ } from '../ui/dom.js';
import { scheduleViewport } from '../ui/viewport.js';
import { interruptRecording } from '../voice/record.js';
import { stopSpeech } from '../voice/speech.js';

function suspend(){
  cancelPress();
  stopDownload();
  stopSpeech();
  suspendNotices();
  applyMode(null);
  closePending();
  interruptRecording();
  clearConfirmation();
  if($('confirmControl')?.open)$('confirmControl').close();
  closeDraftPhoto();
  if($('viewer')?.open)$('viewer').close();
}
window.addEventListener('pagehide',suspend);
window.addEventListener('gate-suspend',suspend);
// The gate reopens streams after verifying the same session family. Only
// reconcile receipts here; a transport failure never authorizes another POST.
window.addEventListener('gate-resume',()=>{
  if (full || gateLocked() || !receiptScope) return;
  resetBackground();
  loadNotices();
  scheduleViewport();
  checkPending();
});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden)return;
  if(!continuousTab())return suspend();
  // Never keep the microphone recording after the user leaves the tab.
  interruptRecording();
  stopSpeech();
});
$('lab-logout').addEventListener('click',suspend,true);
