import { docViewer } from '../attachments/reader.js';
import { clearConfirmation } from '../composer/send.js';
import { cachedPeer, gateLocked, localOnly, navigationLocked } from '../connection/gate.js';
import { allowed, meta } from '../connection/profile.js';
import { cancelEdge } from './edge.js';
import { leaveChat, selectPeer, selectedPeer } from './select.js';
import { cancelPendingReply } from '../push/route.js';
import { clearPendingAction } from '../receipts/pending.js';
import { receiptScope } from '../receipts/vault.js';
import { $, installedApp, phoneLayout, touchScreen } from '../ui/dom.js';
import { scheduleViewport } from '../ui/viewport.js';
export { activeScreen, cancelDirectoryChoice, canOpenReply, choosePeer, claimReplyFragment, commitEdge, directoryReady, endMobileEditing, enterReplyChat, enterScreen, goingBack, level, needsReplyFrame, needsReplySlot, present, reserveReplyScreen, restoreDirectoryPreview, resumeRoute, unwindReplyFragment };

// History contains opaque coordinates only. Drafts, files,
// selections and reading anchors stay in the existing per-peer memory.
const navId=Math.random().toString(36).slice(2);
let screens=[{}],level=0,goingBack=false,blockedRoute=null;
function markScreen(push,spare=false){
  try{
    history[push?'pushState':'replaceState']({consolePage:navId,level,spare},'');
    // A reserved slot must not replace the directory's key.
    if(!spare){
      const entry=window.navigation?.currentEntry;
      screens[level].entryKey=entry?.key;
      screens[level].entryIndex=entry?.index;
      screens[level].depth=history.length;
    }
    return true;
  }catch{return false}
}
markScreen(false);
// A notification click is not an activation in the page. With an older
// document behind the directory WebKit's UI Back can skip a pushState
// made here AND the directory. Use one native joint-history step instead.
// The inert documents contain no route, code or external resources.
let replyTrack=null;
function appleReplyHistory(){
  return document.documentElement.classList.contains('ios')&&history.length>1;
}
function needsReplyFrame(){
  return (installedApp()||!!replyTrack)&&appleReplyHistory();
}
function historyFrame(){
  const frame=document.createElement('iframe');
  frame.hidden=true;
  frame.setAttribute('sandbox','');
  return frame;
}
function framePage(frame,title){
  return new Promise(done=>{
    frame.addEventListener('load',done,{once:true});
    frame.srcdoc='<title>'+title+'</title>';
    if(!frame.isConnected)document.body.append(frame);
  });
}
async function startFrame(frame){
  await framePage(frame,'Directory');
  // Navigating inside the initial load replaces the first document.
  await new Promise(done=>setTimeout(done,0));
}

// An installed launch can have a hidden predecessor (e.g. about:blank).
// Give the directory its own native position *before* any reply. Otherwise
// a second external fragment after Back can reuse the old chat's entry,
// replay the locator on Back and leave the app. A single extra Back from
// the list now also lands in this document. Never re-push on traversal.
async function prepareDirectory(){
  const nav=window.navigation;
  if(!installedApp()||!appleReplyHistory()||level||document.referrer||nav?.currentEntry?.index!==0||nav.entries().length!==1)return;
  // An ordinary navigation from another origin can also hide its
  // predecessor and suppress the referrer. Leave that Back alone.
  if(nav.activation?.navigationType==='push')return;
  const launch=performance.getEntriesByType('navigation')[0]?.type;
  if(launch!=='navigate'&&!(launch==='reload'&&history.length===2))return;
  const frame=historyFrame();
  // This must finish before the first row becomes interactive, but
  // an unavailable child frame must never block startup.
  let timer;
  const timeout=new Promise(done=>{
    timer=setTimeout(()=>{frame.remove();done()},1500);
  });
  try{
    await Promise.race([startFrame(frame),timeout]);
    if(!frame.isConnected||level||goingBack||history.state?.consolePage!==navId)return frame.remove();
    await Promise.race([framePage(frame,'List'),timeout]);
    if(!frame.isConnected)return;
    const track=directoryTrack={frame,key:screens[0].entryKey,depth:history.length,spent:false,refill:null};
    // The parent may expose the old chat state again at the landing.
    frame.onload=e=>{
      if(!e.isTrusted||track.refill||level)return;
      track.spent=!track.spent;
      markScreen(false);
    };
  }finally{clearTimeout(timer)}
}
let directoryReady,directoryTrack=null,directoryChoice=null;
document.addEventListener('DOMContentLoaded',()=>{directoryReady=prepareDirectory()},{once:true});
// Never navigate in response to Back. Only a new choice may prune the
// old Forward branch and reuse the single directory step. The child
// must finish first, otherwise Back would consume it above the chat.
function refillDirectory(){
  const track=directoryTrack;
  if(!track||level||goingBack||spareScreen())return;
  if(track.refill)return track.refill;
  if(!track.spent||!track.frame.isConnected||history.state?.consolePage!==navId||
     window.navigation?.currentEntry?.key!==track.key)return;
  track.spent=false;
  let timer;
  const timeout=new Promise(done=>{
    timer=setTimeout(()=>{track.frame.remove();directoryTrack=null;done()},1500);
  });
  return track.refill=Promise.race([framePage(track.frame,'List'),timeout]).finally(()=>{
    clearTimeout(timer);
    track.refill=null;
  });
}
function cancelDirectoryChoice(){directoryChoice=null}
for(const event of ['pagehide','gate-suspend','popstate'])
  window.addEventListener(event,cancelDirectoryChoice);
async function choosePeer(peer){
  if(navigationLocked()||!allowed(peer)||localOnly()&&!cachedPeer(peer))return;
  cancelPendingReply();
  cancelDirectoryChoice();
  const refill=refillDirectory();
  if(refill){
    const request=directoryChoice={family:receiptScope};
    await refill;
    if(request!==directoryChoice)return;
    cancelDirectoryChoice();
    if(request.family!==receiptScope||level||goingBack)return;
  }
  selectPeer(peer);
}
function dropReplyTrack(){
  replyTrack?.frame.remove();
  replyTrack=null;
}
async function reserveReplyScreen(stillValid, retry){
  if(replyTrack?.opening)return;
  dropReplyTrack();
  const frame=historyFrame();
  const track=replyTrack={frame,opening:true,atChat:false};
  const refill=refillDirectory();
  if(refill){
    await refill;
    if(track!==replyTrack)return;
    if(level||!stillValid()){dropReplyTrack();return retry()}
  }
  await startFrame(frame);
  if(track!==replyTrack)return;
  if(level||!stillValid()){
    dropReplyTrack();
    return retry();
  }
  await framePage(frame,'Chat');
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
    retry();
  };
  markScreen(false,true);
  retry();
}
function saveDirectory(){
  if(!$('peers').clientHeight)return;
  const screen=screens[level];
  screen.list=$('peers').scrollTop;
  screen.side=$('sidebar').scrollTop;
}
function spareScreen(){
  return !level&&history.state?.consolePage===navId&&history.state.spare===true;
}
function enterScreen(screen){
  cancelDirectoryChoice();
  blockedRoute=null;
  cancelEdge();
  // Selecting from settings replaces the dismissed sheet, not the list.
  const previous=screens[level];
  const reuse=spareScreen();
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
  enterScreen({dialog,peer:selectedPeer});
  dialog.showModal();
}
function endMobileEditing(){
  if(!touchScreen||!phoneLayout.matches)return;
  const field=document.activeElement;
  if(field===$('filter')||field===$('input'))field.blur();
  scheduleViewport();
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
  if(!next&&pending.peer&&!pending.dialog)cancelPendingReply();
  if(pending.reopen&&next===from-1){
    delete pending.reopen;
    if(!gateLocked()&&(!pending.dialog||pending.dialog.open))enterScreen(pending);
    if(!navigationLocked())return;
  }
  for(let i=from;i>level;i--){
    const d=screens[i].dialog;
    if(!d?.open)continue;
    if(d===$('pendingDialog'))clearPendingAction();
    if(d===$('confirmControl'))clearConfirmation();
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
  if(peer!==selectedPeer){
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
  if(!family||family!==receiptScope||family!==meta?.sessionFamily||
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
  if(e.state?.consolePage!==navId){
    // After reloading over a child step WK can return the old document's
    // state for our directory. Match only the live page's own entry key;
    // never route to a peer or replay a dialog from foreign state.
    const entry=window.navigation?.currentEntry;
    if(e.isTrusted&&level===1&&!location.hash&&needsReplyFrame()&&!replyTrack?.atChat&&
       entry?.sameDocument&&entry.key===screens[0].entryKey){
      restoreScreen(0);
      markScreen(false);
    }
    return;
  }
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
  cancelPendingReply();
  if(!allowed(selectedPeer)){leaveChat();return}
  if(level)previousScreen();else leaveChat();
});

function activeScreen(){return screens[level]}
function restoreDirectoryPreview(){
  $('sidebar').scrollTop=screens[0].side||0;
  $('peers').scrollTop=screens[0].list||0;
}
function commitEdge(){
  // The OS may also finish a native Back for this gesture. Return to
  // the directory locally, leaving one list slot for that traversal.
  // Reuse it on re-entry instead of accumulating entries.
  if(level===1){
    const owned=history.state?.consolePage===navId&&history.state.level===1;
    restoreScreen(0);
    screens.length=1;
    markScreen(false,owned);
  }else previousScreen();
}

// Push supplies a resolved peer, never a stack index or a URL.
function canOpenReply(){return !goingBack&&!activeScreen().dialog}
// Native Back also skips unactivated pushState entries in an iOS
// window reporting browser mode. Only a resolved reply can take this
// path. Never add a directory guard to an ordinary browser window.
function needsReplySlot(){return !level&&!spareScreen()&&appleReplyHistory()&&!replyTrack?.atChat}
function enterReplyChat(peer){
  // A notification replaces the current chat; Back goes to the directory.
  if(selectedPeer!==peer){
    const replace=level===1&&!!screens[level].peer;
    if(replace)screens[level]={...screens[level],peer};
    selectPeer(peer,replace);
  }
}
function claimReplyFragment(event,duplicate=false){
  const current=screens[level],nav=window.navigation;
  // A cold #reply is part of the initial document. A warm navigation
  // can instead have *already* pushed a same-document fragment.
  const entry=nav?.currentEntry;
  const prior=event&&nav?.entries()[entry?.index-1];
  const incoming=event?.isTrusted&&event.newURL===location.href&&event.oldURL===location.href.split('#')[0];
  const added=incoming&&history.state==null&&
    (current.entryKey?prior?.sameDocument&&prior.key===current.entryKey:history.length===current.depth+1);
  // WK may copy the key and state onto the fragment. Check both
  // adjacent positions and URLs before stripping the locator.
  const extra=duplicate&&incoming&&entry?.sameDocument&&entry.url===event.newURL&&
    prior?.sameDocument&&prior.url===event.oldURL&&current.entryKey&&
    prior.key===current.entryKey&&prior.index===current.entryIndex&&entry.index===prior.index+1;
  history.replaceState(history.state,'',location.pathname+location.search);
  if(duplicate){
    // The worker may win before WebKit commits the very same launch.
    // Discard only that extra entry over the *current* view, not the
    // screen the notification originally opened (it may be gone).
    // Older WebKit exposes no entry keys. Only unwind a trusted +1
    // fragment over the resolved chat still owned by its live frame.
    const overReply=!nav&&added&&level===1&&replyTrack?.atChat&&current.peer===selectedPeer;
    if((extra||overReply)&&needsReplyFrame()&&!navigationLocked()&&!goingBack&&
       (!current.dialog||current.dialog.open)){
      goingBack=true;
      history.back();
    }
    return;
  }
  // After consuming the very first child step WK can give a new external
  // fragment the directory's key AND state. Adding another child there
  // can expose about:srcdoc as the top-level destination on viewer Back.
  // Keep this landing at level zero and give the chat a distinct key.
  if(incoming&&!level&&directoryTrack?.spent&&current.entryKey&&prior?.sameDocument&&
     prior.key===current.entryKey&&nav.currentEntry.key===current.entryKey){
    dropReplyTrack();
    markScreen(false);
    markScreen(true,true);
    return;
  }
  // Without the Navigation API a warm push can add a duplicate over
  // the open reader. Pop just that verified entry, not the reader.
  if(added&&current.dialog===docViewer&&docViewer.open&&!navigationLocked()&&!goingBack){
    goingBack=true;
    history.back();
    return;
  }
  // WK can deliver an external launch directly to hashchange without a
  // cancelable navigate. A distinct adjacent entry already replaced Forward:
  // reuse it. Popping it and creating a child step instead can leave WebKit
  // reusing the same parent key on the next launch.
  if(added&&!level&&(!needsReplyFrame()||nav?.currentEntry?.key&&nav.currentEntry.key!==current.entryKey)){
    dropReplyTrack();
    // The external launch may instead have pruned the consumed list
    // position itself. In that case it is the list, not a spare chat.
    const landing=directoryTrack?.spent&&history.length===directoryTrack.depth;
    markScreen(false,!landing);
  }else if(added&&(!level||level===1&&current.peer&&!current.dialog)){
    return {key:nav?.currentEntry?.key,screen:current};
  }else if(event&&history.state==null){
    markScreen(false);
  }
}
function unwindReplyFragment(slot){
  // Only traverse a verified extra fragment above this document's
  // directory or chat, never an unknown entry or while locked.
  const nav=window.navigation,entry=nav?.currentEntry;
  const prior=entry&&nav.entries()[entry.index-1];
  const adjacent=slot.key?entry?.key===slot.key&&prior?.sameDocument&&prior.key===screens[level].entryKey:
    !nav&&history.state==null&&slot.screen===screens[level]&&history.length===slot.screen.depth+1;
  if(adjacent&&(level===1||!level&&needsReplyFrame())){
    goingBack=true;
    history.back();
    return true;
  }
}
