// History contains opaque coordinates only. Drafts, files,
// selections and reading anchors stay in the existing per-peer memory.
const navId=Math.random().toString(36).slice(2);
let screens=[{}],level=0,goingBack=false,edge=null,blockedRoute=null;
function markScreen(push,spare=false){
  try{
    history[push?'pushState':'replaceState']({consolePage:navId,level,spare},'');
    // A reserved slot must not replace the directory's key.
    if(!spare){
      screens[level].entryKey=window.navigation?.currentEntry?.key;
      screens[level].depth=history.length;
    }
    return true;
  }catch{return false}
}
markScreen(false);
// A notification click is not an activation in the page. With an older
// document behind the directory WebKit's UI Back can skip a pushState
// made here AND the directory. Use one native joint-history step instead.
// The two inert documents contain no route, code or external resources.
let replyTrack=null;
function needsReplyFrame(){
  return installedApp()&&document.documentElement.classList.contains('ios')&&history.length>1;
}
function dropReplyTrack(){
  replyTrack?.frame.remove();
  replyTrack=null;
}
async function reserveReplyScreen(job){
  if(replyTrack?.opening)return;
  dropReplyTrack();
  const frame=document.createElement('iframe');
  const track=replyTrack={frame,opening:true,atChat:false};
  frame.hidden=true;
  frame.setAttribute('sandbox','');
  const loaded=()=>new Promise(done=>frame.addEventListener('load',done,{once:true}));
  const directory=loaded();
  frame.srcdoc='<title>Directory</title>';
  document.body.append(frame);
  await directory;
  // Navigating inside the initial load replaces the first document.
  await new Promise(done=>setTimeout(done,0));
  if(track!==replyTrack)return;
  if(job!==pendingReply||!replyReady()||level||job.family!==receiptScope||!allowed(job.peer)){
    dropReplyTrack();
    return openPendingReply();
  }
  const chat=loaded();
  frame.srcdoc='<title>Chat</title>';
  await chat;
  if(track!==replyTrack)return;
  track.opening=false;
  track.atChat=true;
  // Only the child traverses; the parent gets no popstate. There are
  // exactly two positions until a new route prunes Forward.
  frame.onload=event=>{
    if(!event.isTrusted||track!==replyTrack)return;
    track.atChat=!track.atChat;
    restoreScreen(track.atChat?1:0);
    markScreen(false);
    openPendingReply();
  };
  markScreen(false,true);
  openPendingReply();
}
function saveDirectory(){
  if(!$('peers').clientHeight)return;
  const screen=screens[level];
  screen.list=$('peers').scrollTop;
  screen.side=$('sidebar').scrollTop;
}
function enterScreen(screen){
  blockedRoute=null;
  cancelEdge();
  // Selecting from settings replaces the dismissed sheet, not the list.
  const previous=screens[level];
  const reuse=!level&&history.state?.consolePage===navId&&history.state.spare===true;
  if(!level&&!reuse)dropReplyTrack();
  const replace=previous.dialog&&!previous.dialog.open;
  if(replace&&goingBack){
    // The old sheet's traversal is already pending. Re-push the new
    // screen on arrival, without dismissing it or reusing its action.
    screens[level]=screen;
    screen.reopen=true;
    return;
  }
  if(!replace){
    saveDirectory();
    level++;
  }
  screens.length=level;
  screens.push(screen);
  markScreen(!replace&&!reuse);
}
function present(dialog){
  if(dialog.open)return;
  // close events are queued. A second confirmation can already be
  // opening in the same sheet before the first close event arrives.
  enterScreen({dialog,peer:state.selected});
  dialog.showModal();
}
function endMobileEditing(){
  if(!touchScreen||!phoneLayout.matches)return;
  const field=document.activeElement;
  if(field===$('filter')||field===$('input'))field.blur();
  scheduleViewport();
}
function leaveChat(){
  cancelHistory();
  cancelEdge();
  replyJump?.abort();
  composerWrap.classList.remove('returned-chat');
  endMobileEditing();
  clearLimits();
  resetComposer();rememberComposer();parkChat();
  document.body.classList.remove('chatting');
  placeSpinner();
  state.selected=null;
  delete $('input').dataset.recipient;
  restoreComposer(null);
  disconnectActivity();renderPeers();renderLog();updateSendState();
}
function restoreScreen(next){
  blockedRoute=null;
  goingBack=false;
  cancelEdge();
  const screen=screens[next];
  if(!screen)return;
  const from=level;
  level=next;
  const pending=screens[from];
  if(!next&&pending.peer&&!pending.dialog)pendingReply=null;
  if(pending.reopen&&next===from-1){
    delete pending.reopen;
    if(!gateLocked()&&(!pending.dialog||pending.dialog.open))enterScreen(pending);
    if(!navigationLocked())return;
  }
  for(let i=from;i>level;i--){
    const d=screens[i].dialog;
    if(!d?.open)continue;
    if(d===$('pendingDialog'))pendingAction=null;
    if(d===$('confirmControl'))confirmation=null;
    d.close();
  }
  if(navigationLocked()){
    // The browser has already traversed. Keep only the latest destination,
    // never a pending action or a second request to navigate.
    blockedRoute={family:receiptScope,screen};
    return;
  }
  renderRoute(screen);
  // Forward must never resurrect an old approval, photo or confirmation.
  if(!gateLocked()&&screen.dialog===$('settings')&&!screen.dialog.open)screen.dialog.showModal();
}
function renderRoute(screen){
  // Forward or a legacy warm fragment can land on a discarded reader.
  // Never refetch, or strand a push behind an invisible modal.
  if(screen.dialog===docViewer&&!docViewer.open)return previousScreen();
  const peer=screen.peer&&allowed(screen.peer)&&(!localOnly()||cachedPeer(screen.peer))?screen.peer:null;
  if(peer!==state.selected){
    if(peer)selectPeer(peer,true);
    else leaveChat();
  }
  if(screen.list!=null){
    $('sidebar').scrollTop=screen.side;
    $('peers').scrollTop=screen.list;
  }
}
function resumeRoute(){
  if(!blockedRoute||navigationLocked())return;
  const {family,screen}=blockedRoute;
  blockedRoute=null;
  const position=history.state;
  if(!family||family!==receiptScope||family!==state.meta?.sessionFamily||
     window.gateVerifiedFamily&&window.gateVerifiedFamily!==family||
     goingBack||position?.consolePage!==navId||position.level!==level||screen!==screens[level])return;
  renderRoute(screen);
}
function previousScreen(){
  if(goingBack||!level)return;
  cancelEdge();
  if(history.state?.consolePage!==navId||history.state.level!==level){
    restoreScreen(level-1);
    return;
  }
  goingBack=true;
  history.back();
}
window.addEventListener('popstate',e=>{
  if(e.state?.consolePage!==navId)return;
  // Both child positions share one parent entry. A dialog Back can
  // report its original directory state even with the chat still open.
  const next=e.state.level===0&&replyTrack?.atChat?1:e.state.level;
  restoreScreen(next);
  if(level===next&&history.state?.level!==level)markScreen(false);
});
document.addEventListener('close',e=>{
  if(screens[level].dialog===e.target&&!e.target.open)previousScreen();
},true);
$('back').addEventListener('click',()=>{
  pendingReply=null;
  if(!allowed(state.selected)){leaveChat();return}
  if(level)previousScreen();else leaveChat();
});
