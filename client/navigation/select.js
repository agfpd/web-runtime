function selectPeer(name,restoring=false) {
  if(!allowed(name)||navigationLocked()||(localOnly()&&!cachedPeer(name)))return;
  cancelEdge();
  if(name!==state.selected){
    endMobileEditing();
    composerWrap.classList.remove('returned-chat');
  }
  if(!restoring)pendingReply=null;
  if(!restoring && name!==state.selected)enterScreen({peer:name});
  if(name!==state.selected)cancelHistory();
  const warm=takeWarm(name);
  cancelWarm();hoverPeer=null;
  resetComposer();
  rememberComposer();
  if(name!==state.selected)parkChat();
  state.selected = name; $('input').dataset.recipient = name;
  if(localOnly())clearLimits();else loadLimits();
  delete state.unread[name];
  document.body.classList.add('chatting');
  placeSpinner();
  restoreComposer(name);
  const reuse=adoptPage(name)||parked.get(name);
  parked.delete(name);
  visits.set(name,(visits.get(name)||0)+1);
  renderPeers(); renderChatHeader(); renderLog(false,reuse);
  const saved = drafts.get(name);
  if (saved?.tail === false) { followTail = false; readingAnchor=saved.anchor; $('log').scrollTop = saved.top; preserveReading(); }
  if(localOnly()){
    isolateSurface();updateSendState();scheduleViewport();
    return;
  }
  if (!state.historyLoaded[name]||state.historyLoadError[name]) loadPeerHistory(name,warm);
  else recoverChat(name,true);
  scheduleWarm();
  makePicker();loadCommands(name);
  connectActivity(name);
  checkPending();
  updateSendState();
  if (!touchScreen) $('input').focus();
}
