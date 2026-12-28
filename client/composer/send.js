// This is one explicit send, not a persistent outbox or a retry of a POST.
// Keep its exact draft visible until the stage is ready. Neither an edit,
// changing chats nor unlocking a new session can authorize a later send.
let waitingDraft=null;
function canWait(){
  return !batchError(state.pendingFiles)&&state.pendingFiles.every(f=>{
    const j=jobs.get(f);
    return documents.has(f)||freshPhoto(f,j)||
      j?.blob&&j.peer===state.selected&&currentPhoto(f,j)&&['loading','verifying'].includes(j.status);
  });
}
function clearWait(){
  clearTimeout(waitingDraft.timer);
  waitingDraft=null;
  $('waitSend').hidden=true;
}
function cancelWait(why){
  if(!waitingDraft)return;
  clearWait();
  showSendError('Не отправлено: '+why);
  updateSendState();
}
function advanceWait(){
  const job=waitingDraft;
  if(!job)return;
  if(!selected(job.peer,job.epoch)||job.family!==receiptScope||gateLocked()||
      (!full&&window.gateVerifiedFamily&&window.gateVerifiedFamily!==job.family)||
      navigator.onLine===false||Date.now()>=job.deadline)return cancelWait('связь прервана');
  if(job.files!==state.pendingFiles||job.original!==$('input').value||
      job.items.length!==job.files.length||job.items.some((f,i)=>f!==job.files[i]))return cancelWait('черновик изменён');
  // A short background without a Gate suspension only pauses the stage.
  // Wait for checkPhotos() to verify all offsets in the foreground.
  if(document.hidden||job.files.some(f=>jobs.get(f)?.status==='paused'))return;
  if(!canWait())return cancelWait(batchError(job.files)||'загрузка прервана');
  if(blockedBatch())return;
  clearWait();
  dispatchDraft(job);
  updateSendState();
}
$('cancelWait').onclick=()=>cancelWait('отменено');
for(const event of ['gate-suspend','gate-local','pagehide','offline'])
  window.addEventListener(event,()=>cancelWait('связь прервана'));
document.addEventListener('visibilitychange',()=>{if(!document.hidden)advanceWait()});
function sendCurrent() {
  const peer=state.selected;
  if(!peer || gateLocked() || document.hidden || checking || recording || confirmation || waitingDraft) return;
  const original=$('input').value, text=original;
  if (!text.trim() && !state.pendingFiles.length) return;
  if(blockedBatch()&&!canWait())return;
  const error=invalidText(text);
  if(error){showSendError(error,true);return}
  if(!selected(peer,generation)){showSendError('Select the recipient again');return}
  hideMenu();
  const job={peer,original,epoch:generation,files:state.pendingFiles};
  if(blockedBatch()){
    if(navigator.onLine===false){showSendError('Не отправлено: нет сети');return}
    const ttl=1800000;
    waitingDraft={...job,items:[...job.files],family:receiptScope,deadline:Date.now()+ttl,
      timer:setTimeout(()=>cancelWait('истёк срок ожидания'),ttl)};
    showSendError('');
    $('waitSend').hidden=false;
    updateSendState();
    return;
  }
  if(effects.has(action(text))){
    confirmation={...job,route:commandRoute(peer)};
    $('confirmPeer').textContent=peer+' · '+text;
    $('confirmEffect').textContent=effects.get(action(text));
    present($('confirmControl'));
    $('cancelControl').focus();
    return;
  }
  dispatchDraft(job);
}
function dispatchDraft({peer,original,epoch,files,route},confirmed=false){
  const text=original;
  if(confirmed&&route!==commandRoute(peer))return;
  if(!selected(peer,epoch)||gateLocked()||checking||recording||$('input').value!==original||state.pendingFiles!==files||
     invalidText(text)||effects.has(action(text))!==confirmed)return;
  const headers=ownerHeaders(peer);
  if(blockedBatch())return;
  const originalFiles=fileMode()&&files.some(f=>documents.has(f)||jobs.get(f)?.video);
  const photos=files.filter(f=>!documents.has(f));
  if(full&&photos.length)headers['X-Session-Family']=directFamily;
  if(originalFiles)headers['X-Session-Family']=receiptScope;
  let body;
  if(files.length){
    body=new FormData();
    body.append(full&&photos.length?'stagePeer':'peer',peer);body.append('message',text);
    for(const f of files){
      if(documents.has(f)){body.append('files',f,f.name);continue}
      const j=jobs.get(f);
      if(!freshPhoto(f,j))return;
      body.append('files',new Blob(['1'],{type:'application/octet-stream'}),'.stage-'+j.id+(j.video?'.video-'+f.name:j.blob.type==='image/jpeg'?'.jpg':'.png'));
    }
  }else{
    headers['Content-Type']='application/json';
    body=JSON.stringify({peer,message:text});
  }
  const pending=beginAttempt(peer,original,files);
  if(!pending)return;
  const size=photos.map(f=>photoSizes.get(f)).find(Boolean);
  if(size)photoSizes.set(pending,size);
  for(const f of photos)jobs.get(f).submitted=true;
  const name=text.split(/\s+/,1)[0];
  const alias=!files.length && aliases.get(name);
  if(!files.length&&literalSlash(text))headers['X-Web-Literal']='1';
  else if(alias){
    headers['X-Alias-Revision']=alias;
    if(full)headers['X-Require-Alias']=name;
  }else if(full && !files.length && text.startsWith('/'))headers['X-No-Alias']='1';
  pins.delete(peer);
  if(confirmed&&!full)headers['X-Confirm-Control']=peer+':'+text.slice(1).split(' ')[0]+':'+pending.chatId;
  showSendError('');
  $('input').value='';state.pendingFiles=[];
  renderChips();autosize();updateSendState();showOwnAttempt(pending);rememberComposer();
  return submitAttempt(pending,{method:'POST',headers,body},originalFiles).finally(()=>{
    for(const f of photos)if(jobs.get(f)?.submitted)forgetPhoto(f);
  });
}
$('confirmControl').oncancel=()=>{confirmation=null};
$('cancelControl').onclick=()=>{confirmation=null;$('confirmControl').close()};
$('approveControl').onclick=e=>{
  if(!confirmation||!e.isTrusted)return;
  const job=confirmation;
  confirmation=null;$('confirmControl').close();
  dispatchDraft(job,true);
};
$('cmdBtn').onclick=()=>{
  if($('slashMenu').childElementCount)hideMenu();else {showCommands(true);loadCommands(state.selected)}
};
document.addEventListener('pointerdown',e=>{
  if(!e.target.closest('#slashMenu,#cmdBtn,#input'))hideMenu();
});
function menuKey(e){
  const menu=$('slashMenu');
  if(!menu.childElementCount)return false;
  if(e.key==='Escape'){hideMenu();return true}
  if(!menu.firstElementChild.dataset.cmd)return false;
  // An exact verb (including a disabled one) or alias is not a prefix
  // completion. Enter runs its normal validation; only a deliberate menu
  // selection may replace it with a longer suggestion.
  if(e.key==='Enter'&&!e.shiftKey){
    const typed=$('input').value.trim();
    if(typed.startsWith('/')&&(reserved.has(typed.slice(1).toLowerCase())||commands?.has(typed)||
       pins.get(state.selected)?.cmd===typed)){hideMenu();return false}
  }
  if(e.key==='Tab'||(e.key==='Enter'&&!e.shiftKey)){menu.children[highlight].click();return true}
  if(!['ArrowDown','ArrowUp'].includes(e.key))return false;
  menu.children[highlight].classList.remove('hl');
  highlight=(highlight+(e.key==='ArrowDown'?1:-1)+menu.childElementCount)%menu.childElementCount;
  const node=menu.children[highlight];
  node.classList.add('hl');
  if(node.offsetTop<menu.scrollTop)menu.scrollTop=node.offsetTop;
  if(node.offsetTop+node.offsetHeight>menu.scrollTop+menu.clientHeight)menu.scrollTop=node.offsetTop+node.offsetHeight-menu.clientHeight;
  return true;
}
function updateSendState(){
  const hasContent=!!$('input').value.trim()||state.pendingFiles.length>0;
  $('composer').classList.toggle('has-content',hasContent);
  const ready=!localOnly()&&!!state.selected&&!checking&&!recording&&!waitingDraft&&hasContent&&canWait();
  $('sendBtn').disabled=!ready;
  $('sendBtn').classList.toggle('ready',ready);
  $('attachBtn').disabled=localOnly()||!state.selected||checking||!!recording;
  $('cmdBtn').disabled=$('attachBtn').disabled||state.pendingFiles.length>0;
  $('micBtn').disabled=$('cmdBtn').disabled;
}
