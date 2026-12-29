import { makePicker } from '../attachments/picker.js';
import { loadCommands } from '../composer/commands.js';
import { rememberComposer, restoreComposer } from '../composer/drafts.js';
import { updateSendState } from '../composer/send.js';
import { resetComposer } from '../composer/visit.js';
import { cachedPeer, isolateSurface, localOnly, navigationLocked } from '../connection/gate.js';
import { allowed } from '../connection/profile.js';
import { recoverChat } from '../connection/streams.js';
import { renderChatHeader } from '../dialog/header.js';
import { clearUnread, renderPeers } from '../fleet/directory.js';
import { clearLimits, loadLimits } from '../fleet/limits.js';
import { cancelHistory, hasHistory, historyFailed, loadPeerHistory } from '../history/pages.js';
import { restoreReading } from '../history/position.js';
import { renderLog } from '../history/reconcile.js';
import { parkChat, resetWarming, scheduleWarm, takeWarm, visitChat } from '../history/warm.js';
import { cancelEdge } from './edge.js';
import { endMobileEditing, enterScreen } from './screens.js';
import { cancelReplyJump } from '../push/jump.js';
import { cancelPendingReply } from '../push/route.js';
import { checkPending } from '../receipts/probe.js';
import { placeSpinner } from '../settings/settings.js';
import { connectActivity, disconnectActivity } from '../turns/stream.js';
import { $, composerWrap, touchScreen } from '../ui/dom.js';
import { scheduleViewport } from '../ui/viewport.js';
export { leaveChat, selectPeer, selectedPeer };

let selectedPeer=null;
function selectPeer(name,restoring=false) {
  if(!allowed(name)||navigationLocked()||(localOnly()&&!cachedPeer(name)))return;
  cancelEdge();
  if(name!==selectedPeer){
    endMobileEditing();
    composerWrap.classList.remove('returned-chat');
  }
  if(!restoring)cancelPendingReply();
  if(!restoring && name!==selectedPeer)enterScreen({peer:name});
  if(name!==selectedPeer)cancelHistory();
  const warm=takeWarm(name);
  resetWarming();
  resetComposer();
  rememberComposer();
  if(name!==selectedPeer)parkChat();
  selectedPeer = name; $('input').dataset.recipient = name;
  if(localOnly())clearLimits();else loadLimits();
  clearUnread(name);
  document.body.classList.add('chatting');
  placeSpinner();
  restoreComposer(name);
  const reuse=visitChat(name);
  renderPeers(); renderChatHeader(name); renderLog(false,reuse);
  restoreReading(name);
  if(localOnly()){
    isolateSurface();updateSendState();scheduleViewport();
    return;
  }
  if (!hasHistory(name)||historyFailed(name)) loadPeerHistory(name,warm);
  else recoverChat(name,true);
  scheduleWarm();
  makePicker();loadCommands(name);
  connectActivity(name);
  checkPending();
  updateSendState();
  if (!touchScreen) $('input').focus();
}
function leaveChat(){
  cancelHistory();
  cancelEdge();
  cancelReplyJump();
  composerWrap.classList.remove('returned-chat');
  endMobileEditing();
  clearLimits();
  resetComposer();rememberComposer();parkChat();
  document.body.classList.remove('chatting');
  placeSpinner();
  selectedPeer=null;
  delete $('input').dataset.recipient;
  restoreComposer(null);
  disconnectActivity();renderPeers();renderLog();updateSendState();
}
