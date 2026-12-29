import { stopDownload } from '../attachments/download.js';
import { closeDraftPhoto } from '../attachments/draft-viewer.js';
import { hideMenu, resetCommands } from './commands.js';
import { clearReplySelection } from './selection.js';
import { cancelWait, clearConfirmation } from './send.js';
import { allowed } from '../connection/profile.js';
import { selectedPeer } from '../navigation/select.js';
import { closePending } from '../receipts/pending.js';
import { clearDisclosure } from '../turns/disclosure.js';
import { $ } from '../ui/dom.js';
import { cancelRecording } from '../voice/record.js';
import { stopSpeech } from '../voice/speech.js';
export { generation, resetComposer, selected };

// Async work belongs to one visit, even when reopening the same peer.
let generation=0;
function selected(peer,epoch) {
  return generation===epoch && peer===selectedPeer && allowed(peer) &&
    $('input')?.dataset.recipient===peer && $('chatPeer')?.textContent===peer;
}
function resetComposer() {
  clearReplySelection();
  cancelWait('чат закрыт');
  closeDraftPhoto();
  stopDownload();
  stopSpeech();
  clearDisclosure(null,false);
  closePending();
  generation++;
  resetCommands();
  clearConfirmation();
  cancelRecording();
  hideMenu();
  $('fileInput')?.remove();
  if ($('confirmControl')?.open) $('confirmControl').close();
  if ($('viewer')?.open) $('viewer').close();
}
