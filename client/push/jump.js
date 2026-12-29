import { allowed } from '../connection/profile.js';
import { journalMessage } from '../history/journal.js';
import { hasHistory, refreshReply } from '../history/pages.js';
import { centerReply } from '../history/position.js';
import { scheduleRead } from '../history/unread.js';
import { selectedPeer } from '../navigation/select.js';
import { replyReady } from './route.js';
import { receiptScope } from '../receipts/vault.js';
import { chatLog } from '../ui/dom.js';
export { cancelReplyJump, jumpToReply, locatingReply };

let replyJump=null;
function locatingReply(peer){return replyJump?.peer===peer&&!replyJump.signal.aborted}
function cancelReplyJump(){replyJump?.abort()}
function jumpToReply({peer,id,family}){
  replyJump?.abort();
  if(!Number.isSafeInteger(id)||id<=0||selectedPeer!==peer)return;
  const ctl=replyJump=new AbortController(),{signal}=ctl;
  ctl.peer=peer;
  const timer=setTimeout(()=>ctl.abort(),12000);
  const observer=new MutationObserver(find);
  const cancel=()=>ctl.abort();
  for(const event of ['pointerdown','wheel','keydown','pagehide','gate-suspend','popstate'])
    window.addEventListener(event,cancel,{capture:true,signal});
  signal.addEventListener('abort',()=>{observer.disconnect();clearTimeout(timer);scheduleRead()},{once:true});
  const valid=()=>!signal.aborted&&replyReady()&&family===receiptScope&&allowed(peer)&&selectedPeer===peer;
  let checked=false;
  async function find(){
    if(!valid())return cancel();
    if(!hasHistory(peer)||chatLog.dataset.peer!==peer)return;
    const row=chatLog.querySelector('.msg.in[data-row="'+id+'"]');
    if(!row){
      // Reconcile a warm or paged chat only within its existing scope.
      // Do not touch showAll, the older cursor or another session.
      if(checked)return;
      checked=true;
      await refreshReply(peer,id,signal,valid);
      return;
    }
    const message=journalMessage(peer,id);
    if(message?.dir!=='in'||message.kind)return cancel();
    observer.disconnect();
    requestAnimationFrame(()=>{
      if(!valid()||!row.isConnected)return cancel();
      cancel();
      centerReply(row);
      chatLog.querySelector('.push-target')?.classList.remove('push-target');
      row.classList.add('push-target');
      setTimeout(()=>row.classList.remove('push-target'),5000);
    });
  }
  observer.observe(chatLog,{childList:true});
  find();
}
