const retrySendNotice='Не отправлено. Нажмите отправить ещё раз';
function showSendError(text,validation=false) {
  const el = $('sendError');
  // A ready attachment is not a delivery receipt. Background validation
  // must neither clear this notice nor repeat its live announcement.
  if(validation&&!text&&(el.dataset.reason?.startsWith('Не отправлено: ')||
      state.pendingFiles.length&&el.dataset.reason===retrySendNotice))return;
  el.dataset.validation=validation?'yes':'no';
  el.dataset.reason = text || '';
  el.textContent = text || '';
  el.style.display = text ? 'block' : 'none';
  showRecovery();
}
// ── composer: commands ───────────────────────────────────────────────────────
const effects=new Map([
  ['/new','Reset this session and its context, even if busy.'],
  ['/compact','Compact this session. Earlier details may be lost.'],
  ['/stop','Interrupt current work on ALL live runtimes of this peer.'],
  ['/wake','Wake this peer.'],
  ['/activity on','Enable activity tracking for this peer in the console.'],
  ['/activity off','Disable activity tracking for this peer in the console.']
]);
effects.set('/start','Clear the stop flag for this peer.');
effects.set('/refresh','Refresh the session on the next input.');
effects.set('/interrupt',effects.get('/stop'));
function action(text){
  if(state.pendingFiles.length)return '';
  return full?text.trim().toLowerCase().split(/\s+/).join(' '):text;
}
const aliases=new Map();
const reserved=new Set(['new','compact','stop','interrupt','start','wake','refresh','activity','__proto__','constructor']);
let writable=false,commandRequest=0;
const pins=new Map();
function pinTypedAlias(){
  const text=$('input').value;
  const cmd=text.split(/\s+/,1)[0];
  const old=pins.get(state.selected);
  if(old && old.cmd!==cmd)pins.delete(state.selected);
  if(aliases.has(cmd)&&!pins.has(state.selected))pins.set(state.selected,{cmd,revision:aliases.get(cmd)});
}
let generation=0, commands=null, highlight=0, checking=false, confirmation=null, recording=null;
function commandRoute(peer){
  const p=state.peers.find(x=>x.personality===peer);
  return JSON.stringify([p?.default_runtime,p?.last_active_runtime,...liveAgents(peer)]);
}
function selected(peer,epoch) {
  return generation===epoch && peer===state.selected && allowed(peer) &&
    $('input')?.dataset.recipient===peer && $('chatPeer')?.textContent===peer;
}
function resetComposer() {
  cancelWait('чат закрыт');
  closeDraftPhoto();
  stopDownload();
  stopSpeech();
  clearDisclosure(null,false);
  closePending();
  generation++;
  commands=null;aliases.clear();writable=false;
  checking=false;
  confirmation=null;
  cancelRecording();
  hideMenu();
  $('fileInput')?.remove();
  if ($('confirmControl')?.open) $('confirmControl').close();
  if ($('viewer')?.open) $('viewer').close();
}
function hideMenu() {
  $('slashMenu').replaceChildren();
  $('slashMenu').style.display='none';
  $('cmdBtn').setAttribute('aria-expanded','false');
  highlight=0;
}
function showCommands(all=false) {
  hideMenu();
  const input=$('input'), prefix=input.value.trimStart();
  if (!state.selected || state.pendingFiles.length || (!all && (!prefix.startsWith('/') || /\s/.test(prefix)))) return;
  const menu=$('slashMenu');
  const epoch=generation;
  if(!commands) {
    const status=document.createElement('button');
    status.type='button';status.className='slash-item';
    status.textContent=menu.dataset.loading==='yes'?'Loading…':'Commands unavailable · retry';
    status.disabled=menu.dataset.loading==='yes';
    status.onclick=()=>loadCommands(state.selected);
    menu.append(status);
  } else for(const [cmd,hint] of commands) {
    if(!all && (!cmd.startsWith(prefix)||prefix===cmd)) continue;
    const item=document.createElement('button');
    item.type='button';item.className='slash-item';item.dataset.cmd=cmd;
    item.innerHTML='<span class="cmd">'+esc(cmd)+'</span><span class="hint">'+esc(hint)+'</span>';
    item.addEventListener('mousedown',e=>e.preventDefault());
    item.onclick=()=>{
      if(epoch!==generation || !commands?.has(cmd) || state.pendingFiles.length) return;
      const prev=input.value;
      hideMenu();
      const partial=prev.startsWith('/')&&!/\s/.test(prev)&&[...commands.keys()].some(c=>c.startsWith(prev));
      if(prev&&!partial&&!aliases.has(cmd)){showSendError('Keep your draft first · this command takes no message',true);return}
      input.value=aliases.has(cmd)?(prev.startsWith(cmd+' ')?prev:cmd+' '+(partial?'':prev)):cmd;
      pins.delete(state.selected);pinTypedAlias();
      showSendError(''); input.focus(); autosize(); updateSendState();
    };
    menu.append(item);
  }
  if(!menu.children.length)return;
  menu.firstElementChild.classList.add('hl');
  menu.style.display='block';menu.scrollTop=0;
  $('cmdBtn').setAttribute('aria-expanded','true');
}
async function loadCommands(peer) {
  const epoch=generation;
  const req=++commandRequest;
  const menu=$('slashMenu');
  menu.dataset.loading='yes';
  if(menu.childElementCount) showCommands(true);
  const {status,body}=await fetchJson('/api/peer/'+encodeURIComponent(peer)+'/commands');
  if (!selected(peer,epoch)||req!==commandRequest) return;
  menu.dataset.loading='no';aliases.clear();commands=null;writable=false;
  if(status===200 && Array.isArray(body?.control) && Array.isArray(body?.aliases)) {
    commands=new Map(); writable=full||body.activityWritable===true;
    for(const c of body.control) {
      if(['/new','/compact','/stop','/wake'].includes(c?.name))commands.set(c.name,effects.get(c.name));
      if(c?.name==='/activity')commands.set(c.name,writable?'Activity · on | off | status':'Activity · status');
    }
    for(const a of body.aliases){
      if(typeof a?.name!=='string'||!/^\/[a-z0-9_]{1,32}$/i.test(a.name)||
        reserved.has(a.name.slice(1).toLowerCase())||!/^[0-9a-f]{64}$/.test(a.revision))continue;
      aliases.set(a.name,a.revision);
      commands.set(a.name,full && a.preview ? a.preview : 'Peer alias · sends expanded text');
    }
    pinTypedAlias();
  }
  if(menu.childElementCount)showCommands(true);
}
function literalSlash(text){
  // This opt-in can only REMOVE authority to interpret a command. Do not
  // downgrade a failed alias/control check into an ordinary send.
  if(!(full?state.meta?.literalInput===1:state.meta?.gateDialog===1))return false;
  const left=text.trimStart();
  if(!left.startsWith('/')||left.trim()==='/')return false;
  const first=left.split(/\s+/,1)[0];
  if(reserved.has(first.slice(1).toLowerCase())||aliases.has(first)||pins.get(state.selected)?.cmd===first)return false;
  return left!==text||first.includes('/',1)||text.includes('\n')||!/^\/[a-z0-9_]{1,32}$/i.test(first);
}
function invalidText(text) {
  if(text.length>16000)return 'Message too long · maximum 16000';
  if(text.includes('\uFFFD')||text.isWellFormed?.()===false)return 'Check message encoding';
  if(!text.trimStart().startsWith('/'))return '';
  if(state.pendingFiles.length)return full||state.meta?.gateDialog===1?'':'Commands cannot include attachments';
  if(literalSlash(text))return '';
  if(!text.startsWith('/'))return 'Check the command arguments';
  const cmd=text.split(/\s+/,1)[0];
  if(!full&&cmd.toLowerCase()==='/interrupt')return 'Use /stop to interrupt all live runtimes';
  if(full && !commands)return 'Commands unavailable · refresh /';
  if(!full && !commands?.has(cmd))return 'Command unavailable for this peer';
  if(full && pins.get(state.selected)?.cmd===cmd && !aliases.has(cmd))return 'Alias removed · check /';
  if(aliases.has(cmd)){
    const pin=pins.get(state.selected);
    if(!pin||pin.cmd!==cmd||pin.revision!==aliases.get(cmd))return 'Alias changed · select it again from /';
    return '';
  }
  if(full || text===cmd)return '';
  if(cmd==='/activity' && (text==='/activity status'||(effects.has(action(text))&&writable)))return '';
  return 'Check the command arguments';
}
