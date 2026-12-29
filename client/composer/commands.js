import { draftFiles, draftQuote, showSendError } from './drafts.js';
import { autosize } from './input.js';
import { updateSendState } from './send.js';
import { generation, selected } from './visit.js';
import { full, meta } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { esc } from '../dialog/markdown.mjs';
import { liveAgents } from '../fleet/limits.js';
import { fleetPeers } from '../fleet/snapshot.js';
import { selectedPeer } from '../navigation/select.js';
import { $ } from '../ui/dom.js';
export { bindCommand, commandEffect, commandRoute, hideMenu, invalidText, loadCommands, menuKey, pinTypedAlias, resetCommands, showCommands };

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
  if(draftFiles.length)return '';
  return full?text.trim().toLowerCase().split(/\s+/).join(' '):text;
}
const aliases=new Map();
const reserved=new Set(['new','compact','stop','interrupt','start','wake','refresh','activity','__proto__','constructor']);
let writable=false,commandRequest=0;
const pins=new Map();
function pinTypedAlias(){
  const text=$('input').value;
  const cmd=text.split(/\s+/,1)[0];
  const old=pins.get(selectedPeer);
  if(old && old.cmd!==cmd)pins.delete(selectedPeer);
  if(aliases.has(cmd)&&!pins.has(selectedPeer))pins.set(selectedPeer,{cmd,revision:aliases.get(cmd)});
}
let commands=null, highlight=0;
function resetCommands(){
  commands=null;aliases.clear();writable=false;
}
function commandRoute(peer){
  const p=fleetPeers().find(x=>x.personality===peer);
  return JSON.stringify([p?.default_runtime,p?.last_active_runtime,...liveAgents(peer)]);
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
  if (!selectedPeer || draftFiles.length || draftQuote || (!all && (!prefix.startsWith('/') || /\s/.test(prefix)))) return;
  const menu=$('slashMenu');
  const epoch=generation;
  if(!commands) {
    const status=document.createElement('button');
    status.type='button';status.className='slash-item';
    status.textContent=menu.dataset.loading==='yes'?'Loading…':'Commands unavailable · retry';
    status.disabled=menu.dataset.loading==='yes';
    status.onclick=()=>loadCommands(selectedPeer);
    menu.append(status);
  } else for(const [cmd,hint] of commands) {
    if(!all && (!cmd.startsWith(prefix)||prefix===cmd)) continue;
    const item=document.createElement('button');
    item.type='button';item.className='slash-item';item.dataset.cmd=cmd;
    item.innerHTML='<span class="cmd">'+esc(cmd)+'</span><span class="hint">'+esc(hint)+'</span>';
    item.addEventListener('mousedown',e=>e.preventDefault());
    item.onclick=()=>{
      if(epoch!==generation || !commands?.has(cmd) || draftFiles.length || draftQuote) return;
      const prev=input.value;
      hideMenu();
      const partial=prev.startsWith('/')&&!/\s/.test(prev)&&[...commands.keys()].some(c=>c.startsWith(prev));
      if(prev&&!partial&&!aliases.has(cmd)){showSendError('Keep your draft first · this command takes no message',true);return}
      input.value=aliases.has(cmd)?(prev.startsWith(cmd+' ')?prev:cmd+' '+(partial?'':prev)):cmd;
      pins.delete(selectedPeer);pinTypedAlias();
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
  if(!(full?meta?.literalInput===1:meta?.gateDialog===1))return false;
  const left=text.trimStart();
  if(!left.startsWith('/')||left.trim()==='/')return false;
  const first=left.split(/\s+/,1)[0];
  if(reserved.has(first.slice(1).toLowerCase())||aliases.has(first)||pins.get(selectedPeer)?.cmd===first)return false;
  return left!==text||first.includes('/',1)||text.includes('\n')||!/^\/[a-z0-9_]{1,32}$/i.test(first);
}
function invalidText(text) {
  if(text.length>16000)return 'Message too long · maximum 16000';
  if(text.includes('\uFFFD')||text.isWellFormed?.()===false)return 'Check message encoding';
  if(!text.trimStart().startsWith('/'))return '';
  if(draftFiles.length)return full||meta?.gateDialog===1?'':'Commands cannot include attachments';
  if(literalSlash(text))return '';
  if(!text.startsWith('/'))return 'Check the command arguments';
  const cmd=text.split(/\s+/,1)[0];
  if(!full&&cmd.toLowerCase()==='/interrupt')return 'Use /stop to interrupt all live runtimes';
  if(full && !commands)return 'Commands unavailable · refresh /';
  if(!full && !commands?.has(cmd))return 'Command unavailable for this peer';
  if(full && pins.get(selectedPeer)?.cmd===cmd && !aliases.has(cmd))return 'Alias removed · check /';
  if(aliases.has(cmd)){
    const pin=pins.get(selectedPeer);
    if(!pin||pin.cmd!==cmd||pin.revision!==aliases.get(cmd))return 'Alias changed · select it again from /';
    return '';
  }
  if(full || text===cmd)return '';
  if(cmd==='/activity' && (text==='/activity status'||(effects.has(action(text))&&writable)))return '';
  return 'Check the command arguments';
}
function commandEffect(text){
  return effects.get(action(text));
}
function bindCommand(headers,peer,text,files){
  const name=text.split(/\s+/,1)[0];
  const alias=!files.length && aliases.get(name);
  if(!files.length&&literalSlash(text))headers['X-Web-Literal']='1';
  else if(alias){
    headers['X-Alias-Revision']=alias;
    if(full)headers['X-Require-Alias']=name;
  }else if(full && !files.length && text.startsWith('/'))headers['X-No-Alias']='1';
  pins.delete(peer);
}
$('cmdBtn').onclick=()=>{
  if($('slashMenu').childElementCount)hideMenu();else {showCommands(true);loadCommands(selectedPeer)}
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
       pins.get(selectedPeer)?.cmd===typed)){hideMenu();return false}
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
