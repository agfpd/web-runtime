import { markUnread, renderPeers } from '../fleet/directory.js';
import { messagesFor, recordLive } from './journal.js';
import { hasHistory } from './pages.js';
import { syncReading } from './position.js';
import { appendMessageRow, renderLog } from './reconcile.js';
import { selectedPeer } from '../navigation/select.js';
import { hasPending } from '../receipts/queue.js';
import { reconcilePending } from '../receipts/reconcile.js';
import { atLedgerEnd, paintPending } from '../receipts/tail.js';
import { replacesReply } from '../turns/replies.js';
import { anchorReplyTurn, liveTurn } from '../turns/state.js';
export { appendLive };

function appendLive(m) {
  const position = recordLive(m);
  if (position==='duplicate') {
    if (reconcilePending(m) && selectedPeer===m.peer) renderLog(true);
    return;
  }
  anchorReplyTurn(m);
  const reconciled = reconcilePending(m);
  if (m.dir === 'in' && m.kind !== 'system' && m.peer !== selectedPeer) {
    markUnread(m.peer);
    renderPeers();
  }
  else if (m.peer!==selectedPeer) renderPeers();
  if (m.peer !== selectedPeer || !hasHistory(m.peer)) return;
  const nearBottom = syncReading();
  // Even a pure tail append can replace an earlier public answer or
  // receipt preview after turn-end. Reconcile both in the same paint.
  const liveT = liveTurn(selectedPeer);
  if(reconciled && !liveT && atLedgerEnd(m)){
    paintPending(!nearBottom,m);return;
  }
  const structural = position==='late' || hasPending(m.peer) || reconciled || liveT !== null ||
    messagesFor(selectedPeer).length === 1 || replacesReply(m);
  if (structural) {
    renderLog(!nearBottom);
    return;
  }
  appendMessageRow(m,nearBottom);
}
