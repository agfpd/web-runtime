import { hasStagedFile, pauseSubmittedFiles } from '../attachments/staging.js';
import { recoverAttempt, retrySendNotice } from '../composer/drafts.js';
import { gateLocked, pausedTab } from '../connection/gate.js';
import { healthLabel } from '../connection/health.js';
import { allowed, feature, full } from '../connection/profile.js';
import { fetchJson, transportFailure } from '../connection/transport.js';
import { renderPeers } from '../fleet/directory.js';
import { appendLive } from '../history/append.js';
import { pendingRow, uploadControl } from './pending.js';
import { receiptGuard, sendWithProbe, uncertain } from './probe.js';
import { dropAttempt, hasAttempt } from './queue.js';
import { matches, repaintAttempt, setVerdict } from './reconcile.js';
import { paintPending } from './tail.js';
import { discardAttempt, hasVault, receiptScope, savePending, sealAttempt } from './vault.js';
import { $ } from '../ui/dom.js';
export { cancelUpload, submitAttempt, uploadActive };

// Only staged bytes can be retried. Entering commit is irreversible even on
// connection loss. The same UUID and captured peer bind every part and receipt.
const staged=new WeakMap();
function uploadActive(p){return staged.has(p)}
function cancelUpload(p){staged.get(p)?.abort()}
async function stageUpload(p,opts,original,controller,valid){
  const family=receiptScope, signal=controller.signal, deadline=Date.now()+240000;
  const check=()=>{
    if(Date.now()>=deadline)controller.abort(new DOMException('Deadline','TimeoutError'));
    signal.throwIfAborted();
    if(!document.getElementById('input')||!hasAttempt(p)||receiptScope!==family||!allowed(p.peer))throw Error();
  };
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function ready(){
    check();
    while(gateLocked()||pausedTab()||navigator.onLine===false){await delay(250);check()}
  }
  const req=new Request(location.origin+'/api/send',{method:'POST',body:opts.body});
  const boundary=req.headers.get('Content-Type').split('boundary=')[1];
  const blob=await req.blob();
  check();
  const sha=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
  const headers={'X-Owner':'1','X-Chat-ID':p.chatId,'X-Session-Family':family,'X-Iapeer-Peer':p.peer,
    'X-Upload-Kind':original?'file':'photo','X-Upload-Boundary':boundary,'X-Upload-Size':String(blob.size),
    'X-Upload-SHA256':Array.from(new Uint8Array(sha),b=>b.toString(16).padStart(2,'0')).join(''),
    'Content-Type':'application/json'};
  const common={method:'POST',redirect:'error',cache:'no-store',headers,body:'{}'};
  const phase=original?'file':'photo';
  let started=false;
  try{
    for(let offset=0;offset<blob.size;){
      const chunk=blob.slice(offset,offset+524288);
      for(let attempt=0;;attempt++){
        await ready();
        const t=performance.now(), ctl=new AbortController();
        const abort=()=>ctl.abort(signal.reason);
        signal.addEventListener('abort',abort,{once:true});
        const timer=setTimeout(()=>ctl.abort(new DOMException('Deadline','TimeoutError')),20000);
        let status,body,reason;
        try{
          started=true;
          ({status,body}=await fetchJson('/api/upload-part',{...common,body:chunk,signal:ctl.signal,
            headers:{...headers,'Content-Type':'application/octet-stream','X-Upload-Offset':String(offset)}}));
          reason=status;
        }catch(e){reason=transportFailure(e,ctl.signal)}
        finally{clearTimeout(timer);signal.removeEventListener('abort',abort)}
        window.gateHealth(phase,reason,performance.now()-t);
        check();
        if(status===200&&body?.next===offset+chunk.size){offset=body.next;break}
        p.reason='Upload · '+healthLabel(reason);
        if(attempt>=2||(status && status!==408 && status<500))throw Error();
        await delay(300*(attempt+1));
      }
      p.progress=Math.floor(100*offset/blob.size);
      p.reason='Uploading '+p.progress+'%';
      const node=document.querySelector('.pending[data-chat-id="'+p.chatId+'"] .upload-progress');
      if(node?.classList.contains('photo-progress')){
        node.style.setProperty('--sent',p.progress+'%');
        node.setAttribute('aria-valuenow',p.progress);
      }else if(node)node.textContent=p.reason;
    }
    await ready();
    check();
    staged.delete(p);
    p.reason='';
    pendingRow(p)?.querySelector('.cancel-upload')?.remove();
    return await sendWithProbe(p,'/api/upload-commit',{...common,signal},valid);
  }finally{
    if(started&&staged.has(p)&&receiptScope===family&&!gateLocked()){
      const cancel=new AbortController(),timer=setTimeout(()=>cancel.abort(),5000);
      fetch('/api/upload-cancel',{...common,signal:cancel.signal}).catch(()=>{}).finally(()=>clearTimeout(timer));
    }
  }
}
async function submitAttempt(p,opts,{originalFiles=false,requireVisit=false}={}) {
  const scope=receiptScope,valid=receiptGuard(p,scope);
  if(hasVault()){
    try{await sealAttempt(p)}
    catch{
      p.status='rejected';
      p.reason='Could not save on this device · keep this draft';
      repaintAttempt(p);
      return;
    }
    if(!$('input') || !hasAttempt(p))return;
    // A spoken reply must still be in the same visible chat after the
    // asynchronous vault write. There is no deferred voice send.
    if(requireVisit&&!valid()){
      setVerdict(p,{peer:p.peer,chatId:p.chatId,status:'rejected',error:'Не отправлено: голосовое сообщение прервано'});
      return;
    }
    if(gateLocked()){p.status='rejected';repaintAttempt(p);return}
  }
  opts.headers['X-Chat-ID']=p.chatId;
  opts.redirect='error';
  const upload=!full && p.files>0;
  const controller=upload?new AbortController():null;
  if(controller)opts.signal=controller.signal;
  const parts=upload&&feature('chunks');
  if(parts){
    staged.set(p,controller);
    pendingRow(p)?.insertAdjacentHTML('beforeend',uploadControl(p));
  }
  const timer=setTimeout(()=>{
    if(controller){
      p.reason=(originalFiles?'File':'Photo')+' send · deadline exceeded';
      controller.abort(new DOMException('Deadline','TimeoutError'));
    }
    if(!staged.has(p))uncertain(p,scope);
  },upload?240000:15000);
  try {
    const {status,body}=parts?await stageUpload(p,opts,originalFiles,controller,valid):
      await sendWithProbe(p,originalFiles?'/api/send-files':'/api/send',opts,valid);
    // A POST may finish after the gate stopped new work. Do not present
    // its response while suspended; the receipt path also reconciles SSE.
    if(gateLocked())await new Promise(resolve=>window.addEventListener('gate-resume',resolve,{once:true}));
    if (!$('input')||gateLocked()||!hasAttempt(p)) return;
    if(status===410&&hasStagedFile(p.originalFiles)){
      // The stage has gone away. Both origins guarantee no send on 410.
      // Restore the draft; the next transmission always needs a new click.
      discardAttempt(p);
      dropAttempt(p);
      pauseSubmittedFiles(p.originalFiles);
      savePending();renderPeers();paintPending(false);
      recoverAttempt(p,p.originalFiles,retrySendNotice);
      return;
    }
    if (status===200 && (body?.ok===true || body?.message?.kind==='system') && matches(body?.message,p) && Number.isSafeInteger(body.message.id)
        && typeof body.message.text==='string') {
      appendLive(body.message);
      return;
    }
    if ((status===200||status===422) && body?.ok===false && body.status==='rejected' && setVerdict(p,body)) return;
    if(!full)p.reason=(originalFiles?'File send':upload?'Photo send':'Message send')+' · '+(status===200?'unconfirmed response':healthLabel(status));
    uncertain(p,scope);
  } catch(e) {
    if(staged.delete(p)){
      if($('input')&&hasAttempt(p)){
        const error=controller.signal.aborted?(controller.signal.reason?.name==='TimeoutError'?'Upload timed out':'Upload canceled'):
          (p.reason?.startsWith('Upload ·')?p.reason:'Upload interrupted');
        setVerdict(p,{peer:p.peer,chatId:p.chatId,status:'rejected',error:error+' · not submitted'});
      }
      return;
    }
    if(!full)p.reason=(originalFiles?'File send':upload?'Photo send':'Message send')+' · '+healthLabel(transportFailure(e,opts.signal));
    uncertain(p,scope);
  }
  finally { clearTimeout(timer); }
}
