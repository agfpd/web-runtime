import { gateLocked } from '../connection/gate.js';
import { selectedPeer } from '../navigation/select.js';
import { $, chatLog, composerWrap, installedApp, touchScreen } from '../ui/dom.js';
export { reserveAccessory };

// iOS can blur the textarea between pointerup and click. Do not move
// a pressed control in that gap; only a real click may perform its action.
// In standalone iOS the accessory bar can survive the OS transition,
// even after Gate blurs the field, with no visualViewport change.
// Reserve once per open chat, not on authentication/network retries.
let accessoryRisk=false;
document.addEventListener('focusin',e=>{
  if(e.target.matches('textarea,input:not([type=file]),[contenteditable=true]'))accessoryRisk=true;
  // Focus precedes the first keyboard bounds. Don't lift the whole chat
  // by 58px minus the safe area before the viewport even starts to move.
  if(touchScreen&&e.target===$('input'))composerWrap.classList.add('awaiting-viewport');
},true);
function reserveAccessory(){
  if(accessoryRisk&&selectedPeer&&installedApp()&&document.documentElement.classList.contains('ios'))
    composerWrap.classList.add('returned-chat');
}
// A completed touch in the middle of the strip reached the feed, not
// the OS. Do not move a button under an ongoing tap or infer from time.
chatLog.addEventListener('click',e=>{
  if(!e.isTrusted||!e.detail||!composerWrap.classList.contains('returned-chat')||
     document.hidden||gateLocked()||document.activeElement===$('input')||
     e.target.closest('button,a,input,textarea,video,audio,[role=button]'))return;
  const vv=window.visualViewport;
  if(!vv||vv.scale!==1||vv.offsetTop||Math.abs(vv.height-document.documentElement.clientHeight)>1)return;
  const fromBottom=vv.height-e.clientY;
  if(e.clientX<vv.width*.22||e.clientX>vv.width*.78||fromBottom<26||fromBottom>48)return;
  accessoryRisk=false;
  composerWrap.classList.remove('returned-chat');
});
window.addEventListener('pagehide',reserveAccessory);
document.addEventListener('visibilitychange',()=>{if(document.hidden)reserveAccessory()});
let releaseFocus;
function releaseComposer(){
  clearTimeout(releaseFocus);
  composerWrap.classList.remove('hold-focus');
}
composerWrap.addEventListener('pointerdown',e=>{
  releaseComposer();
  if(document.activeElement===$('input')&&e.target.closest('button')&&
     !composerWrap.classList.contains('awaiting-viewport')){
    composerWrap.classList.add('hold-focus');
  }
},true);
composerWrap.addEventListener('mousedown',e=>{
  if(touchScreen&&document.activeElement===$('input')&&e.target.closest('button'))e.preventDefault();
},true);
window.addEventListener('pointercancel',releaseComposer,true);
window.addEventListener('pointerup',()=>{
  if(composerWrap.classList.contains('hold-focus'))releaseFocus=setTimeout(releaseComposer,500);
},true);
window.addEventListener('click',releaseComposer);
window.addEventListener('pagehide',releaseComposer);
