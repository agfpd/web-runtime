function appendLive(m) {
  if (state.msgIds.has(m.id)) { if (reconcilePending(m) && state.selected===m.peer) renderLog(true); return; }
  state.msgIds.add(m.id);
  const outOfOrder=m.id < state.lastMsgId;
  state.messages.push(m);

  if(outOfOrder)state.messages.sort((a,b)=>a.id-b.id);
  if (m.id > state.lastMsgId) state.lastMsgId = m.id; // якорь SSE-replay не отстаёт
  // Ход, стартовавший до записи нашего сообщения (гонка verdict/turn-start),
  // привязывается к нему: он на него и отвечает — тогда порядок «сообщение →
  // работа → ответ» держится независимо от того, что успело раньше.
  if (m.dir === 'out') {
    for (const t of (state.turns[m.peer] || [])) {
      if (t.awaitingOwnMsg && t.awaitingOwnMsg===m.chatId) { t.afterId = m.id; t.awaitingOwnMsg = false; }
    }
  }
  const reconciled = reconcilePending(m);
  if (m.dir === 'in' && m.kind !== 'system' && m.peer !== state.selected) {
    state.unread[m.peer] = (state.unread[m.peer] || 0) + 1;
    renderPeers();
  }
  else if (m.peer!==state.selected) renderPeers();
  if (m.peer !== state.selected || !state.historyLoaded[m.peer]) return;
  const log = $('log');
  const nearBottom = syncReading();
  // Even a pure tail append can replace an earlier public answer or
  // receipt preview after turn-end. Reconcile both in the same paint.
  const liveT = liveTurn(state.selected);
  if(reconciled && !liveT && atLedgerEnd(m)){
    paintPending(!nearBottom,m);return;
  }
  const structural = outOfOrder || state.pending.some(p=>p.peer===m.peer) || reconciled || liveT !== null ||
    state.messages.filter(x => x.peer === state.selected).length === 1 || replacesReply(m);
  if (structural) {
    renderLog(!nearBottom);
    return;
  }
  log.insertAdjacentHTML('beforeend', renderMessage(m, true));
  paintedRows.set(log.lastElementChild,renderMessage(m,false));
  if(log.lastElementChild?.previousElementSibling)groupRow(log.lastElementChild.previousElementSibling);
  if (nearBottom) preserveReading();
}
