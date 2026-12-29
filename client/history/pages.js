import { gateLocked, pausedTab } from '../connection/gate.js';
import { allowed, meta } from '../connection/profile.js';
import { refreshing } from '../connection/refresh.js';
import { recovered, retryRead } from '../connection/retries.js';
import { hasRecovery, recoverChat, seedRecovery, streamEpoch } from '../connection/streams.js';
import { fetchJson, readGeneration } from '../connection/transport.js';
import { snapshotAllowed } from '../fleet/snapshot.js';
import { recordPage, refreshOutputRows } from './journal.js';
import { inbox } from './inbox.mjs';
import { ledgerMessages } from './projection.js';
import { renderLog } from './reconcile.js';
import { scheduleWarm } from './warm.js';
import { selectedPeer } from '../navigation/select.js';
import { hasPending } from '../receipts/queue.js';
import { reconcilePending } from '../receipts/reconcile.js';
import { receiptScope } from '../receipts/vault.js';
import { adoptTurns, mergeRestoredTurns } from '../turns/state.js';
import { rememberActivity } from '../turns/stream.js';
export { adoptHistory, canAutoLoadOlder, cancelHistory, commitHistoryHead, compactHistory, hasHistory, hasOlderHistory, historyCutoff, historyFailed, historyScope, isHistoryLoading, loadOlder, loadPeerHistory, loadPeerTurns, loadRecent, mergeMessages, olderError, reconcileHistoryHead, refreshReply, scheduleOutputRefresh, scopedMessages, scopedTurns, sessionStartsFor, showingOlder };

// A scoped page grants local reading. Speculation and live deliveries by
// themselves never move either of the two older-page cursors.
const historyLoaded = Object.create(null);
const historyLoading = Object.create(null);
const historyLoadError = Object.create(null);
const heads = new Map(), localScopes = new Map();
const sessionStarts = Object.create(null), cutoff = Object.create(null);
const showAll = Object.create(null), historyError = Object.create(null);
const loadingOlder = Object.create(null);
const noOlder = Object.create(null), olderBefore = Object.create(null);
const noOlderTurns = Object.create(null), olderTurnsBefore = Object.create(null);
const olderTurnsBeforeId = Object.create(null);

function hasHistory(peer){return historyLoaded[peer]===true}
function isHistoryLoading(peer){return !!historyLoading[peer]}
function historyFailed(peer){return !!historyLoadError[peer]}
function historyScope(peer){return localScopes.get(peer)}
function historyCutoff(peer){return cutoff[peer]}
function sessionStartsFor(peer){return sessionStarts[peer]?.slice()||[]}
function showingOlder(peer){return !!showAll[peer]}
function olderError(peer){return historyError[peer]}
function canAutoLoadOlder(peer){
  return showAll[peer]&&!loadingOlder[peer]&&!historyError[peer]&&hasOlderHistory(peer);
}

function scopedMessages(peer,body,limit){
  const {messages:rows,sessionStarts:starts,cutoff}=body;
  return Array.isArray(rows)&&rows.length<=limit&&Array.isArray(starts)&&starts.every(Number.isFinite)&&
    (starts.length?cutoff===starts.at(-1):cutoff==null)&&
    rows.every((m,i)=>m?.peer===peer&&Number.isSafeInteger(m.id)&&(!i||m.id>rows[i-1].id));
}
function scopedTurns(peer,body){
  return Array.isArray(body.turns)&&body.turns.length<=12&&
    body.turns.every(t=>t?.peer===peer&&typeof t.id==='string'&&t.id.startsWith(peer+':')&&Number.isFinite(t.startedAt));
}

function adoptHistory(peer,page){
  const m=page.messages;
  cutoff[peer]=m.cutoff??null;sessionStarts[peer]=m.sessionStarts;
  noOlder[peer]=m.hasOlder===false;olderBefore[peer]=m.messages[0]?.id;
  noOlderTurns[peer]=page.hasOlder===false;
  olderTurnsBefore[peer]=page.turns[0]?.startedAt;
  olderTurnsBeforeId[peer]=page.turns[0]?.key;
  adoptTurns(peer,page.turns);
  if(/^[a-f0-9]{32}$/.test(page.head))heads.set(peer,page.head);
  rememberActivity(peer);
  mergeMessages(m.messages);
  if(meta.recoverPage===40)seedRecovery(peer,page.epoch,m.messages.at(-1)?.id||0);
  localScopes.set(peer,receiptScope);
  historyLoaded[peer]=true;
}

function mergeMessages(list) {
  return recordPage(list,m=>{
    inbox.receive(m);
    if (hasPending() && reconcilePending(m) && selectedPeer===m.peer) queueMicrotask(()=>renderLog(true));
  });
}

// Only during migration. Re-read an already visible row, never consume the
// delivery cursor or replay the other messages returned on the same page.
let outputRead=false;
function scheduleOutputRefresh(delay=1200){
  if(outputRead)return;
  outputRead=true;
  setTimeout(async()=>{
    const peer=selectedPeer,scope=receiptScope,generation=readGeneration;
    const valid=()=>peer&&selectedPeer===peer&&snapshotAllowed(scope)&&generation===readGeneration&&allowed(peer);
    let repaint=false;
    try{
      if(!valid()||pausedTab())return;
      const pending=ledgerMessages(peer).filter(m=>m.outputPending===true);
      if(!pending.length)return;
      const after=pending[0].id-1;
      const {status,body}=await fetchJson('/api/messages?peer='+encodeURIComponent(peer)+'&after='+after+'&limit=40',{cache:'no-store'});
      if(!valid()||status!==200||!Array.isArray(body?.messages)||body.messages.length>40)return;
      repaint=refreshOutputRows(peer,pending,body);
    }catch{}finally{
      outputRead=false;
      if(repaint&&valid())renderLog(true);
      if(selectedPeer&&ledgerMessages(selectedPeer).some(m=>m.outputPending))
        scheduleOutputRefresh(Math.min(delay*2,15000));
    }
  },delay);
}

async function loadRecent() {
  try {
  // Seed the SSE replay
  // cursor without downloading every chat before one is selected.
  const { status, body } = await fetchJson(meta?.messagePage===40?'/api/messages?limit=1':'/api/messages?limit=300');
  if (status !== 200 || !Array.isArray(body.messages)) return;
  inbox.seed(body.messages);
  // A late prefetch can win the race with SSE. The stream will then
  // discard that id as already merged, so repaint an open chat here.
  const peer=selectedPeer;
  if(mergeMessages(body.messages)&&peer&&hasHistory(peer)&&body.messages.some(m=>m?.peer===peer))renderLog(true);
  } catch {
    // Optional prefetch must not prevent SSE connections or per-peer history retry.
  }
}

// Дефолтный вид чата (правка владельца): последняя + предпоследняя сессия пира —
// «аналог сессии в TUI». Границы вычисляет сервер по транскриптам агента. Старое
// НЕ удалено: durable-стор цел, доступ — кнопкой «load older» (скролл вверх).
// The two scoped GETs share a lifetime, not a retry clock. A slow or
// successful request on one side must never be restarted by the other.
let historyFlight=null;
function cancelHistory(){
  const job=historyFlight;
  if(!job)return;
  historyFlight=null;
  job.controller.abort();
  recovered('history-messages');recovered('history-turns');
  historyLoading[job.peer]=false;
  historyLoadError[job.peer]=true;
  refreshing('chat',false);
}
window.addEventListener('gate-suspend',cancelHistory);
window.addEventListener('gate-resume',()=>{
  const peer=selectedPeer;
  if(peer&&allowed(peer)&&!gateLocked()&&historyLoadError[peer])loadPeerHistory(peer);
});
function beginHistory(peer,warm){
  const scope=receiptScope,generation=readGeneration;
  const controller=warm?.controller||new AbortController(),signal=controller.signal;
  const job=historyFlight={peer,controller};
  job.valid=()=>historyFlight===job&&!signal.aborted&&selectedPeer===peer&&
    generation===readGeneration&&snapshotAllowed(scope)&&allowed(peer);
  job.read=async(kind,path)=>{
    const key='history-'+kind;
    let pending=warm?.[kind];
    while(job.valid()){
      const result=await (pending||fetchJson(path,{signal}));
      if(!job.valid())break;
      const {status}=result;
      if(pending&&status===200&&JSON.stringify(result.body)?.length>750000){
        // Outside the speculative budget. Use a normal foreground read.
        pending=null;continue;
      }
      pending=null;
      if(status&&status!==408&&status!==429&&status<500){
        recovered(key);
        return result;
      }
      await new Promise(resolve=>{
        const stop=()=>{recovered(key);resolve()};
        signal.addEventListener('abort',stop,{once:true});
        retryRead(key,()=>{signal.removeEventListener('abort',stop);resolve()});
      });
    }
    return {status:0};
  };
  return job;
}
async function loadPeerHistory(peer,warm) {
  if (historyLoading[peer]) return;
  const job=beginHistory(peer,warm);
  historyLoading[peer] = true;
  refreshing('chat',true);
  historyLoadError[peer] = false;
  try {
  // Never use unscoped prefetch to infer the visible session boundary.
  const epoch=warm?.epoch??streamEpoch;
  job.messages=job.read('messages','/api/messages?peer=' + encodeURIComponent(peer) + '&scope=sessions'+(meta?.messagePage===40?'&limit=40':''));
  job.actions=loadPeerTurns(peer,false,null,job).catch(()=>false);
  const {status,body}=await job.messages;
  if(!job.valid())return;
  if (status !== 200 || !Array.isArray(body?.messages)) throw new Error('history unavailable');
  // Only a scoped reply proves a boundary. Gate omits null cutoff for
  // peers with no starts. Neither the global replay nor previews qualify.
  if(meta?.sessionFamily){
    if(!scopedMessages(peer,body,meta.messagePage===40?40:1000))throw new Error('invalid history scope');
    localScopes.set(peer,meta.sessionFamily);
  }
  sessionStarts[peer] = Array.isArray(body.sessionStarts) ? body.sessionStarts : [];
  // Граница вида — сервер посчитал её по транскриптам агента. renderLog применяет
  // её САМ ко всему журналу сообщений: сообщения попадают туда не только отсюда, но и
  // из общего префетча loadRecent и из живого SSE — вид обязан держать контракт
  // независимо от происхождения данных (иначе старое протекает мимо фильтра).
  cutoff[peer] = typeof body.cutoff === 'number' ? body.cutoff : null;
  noOlder[peer] = body.hasOlder === false;
  olderBefore[peer] = body.messages[0]?.id;
  mergeMessages(body.messages);

  if(meta?.recoverPage===40 && !hasRecovery(peer)){
    seedRecovery(peer,epoch,body.messages.at(-1)?.id||0);
    recoverChat(peer);
  }
  if(body.messages.length){
    historyLoaded[peer]=true;
    if(selectedPeer===peer)renderLog();
  }
  if(!await job.actions)throw new Error('turn history unavailable');
  if(!job.valid())return;
  historyLoaded[peer]=true;
  } catch {
    if(historyFlight===job)historyLoadError[peer] = true;
  } finally {
    if(historyFlight!==job)return;
    historyFlight=null;
    job.controller.abort();
    historyLoading[peer] = false;
    if(typeof scheduleWarm==='function')scheduleWarm();
    if (selectedPeer === peer) renderLog();
  }
}

// История ХОДОВ (правка владельца): завершённые блоки работы приходят с сервера —
// он их собирает и хранит, поэтому лента с блоками восстанавливается после Cmd+R,
// а не живёт только в пределах вкладки.
// Use the new sizes only as a negotiated pair. An old gateway accepts
// exactly 1000/200, not arbitrary smaller limits.
function compactHistory(meta){
  return meta?.olderMessagePage===250&&meta.olderTurnPage===50;
}
async function loadPeerTurns(peer, older, gap, initial) {
  const before = gap ? gap.before : olderTurnsBefore[peer];
  const query = older ? (compactHistory(meta)?'&limit=50':'&limit=200') + (before === undefined ? '' : '&before=' + before +
    '&beforeId=' + encodeURIComponent(gap?.beforeId || olderTurnsBeforeId[peer] || '')) : '&scope=sessions'+(meta?.turnPage===12?'&limit=12':'');
  const path='/api/turns?peer=' + encodeURIComponent(peer) + query;
  const { status, body } = await (initial?initial.read('turns',path):fetchJson(path));
  if(initial&&!initial.valid())return false;
  if(status===401||status===403){
    if(gap)gap.denied=true;
    else if(older)historyError[peer]='denied';
    return false;
  }
  if (status !== 200 || !Array.isArray(body?.turns)) return false;
  if(initial&&meta?.turnPage===12&&!scopedTurns(peer,body))return false;
  if(!older&&/^[a-f0-9]{32}$/.test(body.head)){
    if(gap)gap.head=body.head;else heads.set(peer,body.head);
  }
  if(gap){
    if(!gap.valid()||body.turns.some(t=>t.peer!==peer||!Number.isFinite(t.startedAt)||!t.id))return false;
    // Never use a reconnect to move the user's older-history cursor.
    const first=body.turns[0];
    gap.more=!!first&&body.hasOlder===true&&first.startedAt>=gap.floor&&
      !body.turns.some(t=>t.id===gap.stop);
    if(gap.more&&first.id===gap.beforeId)return false;
    gap.before=first?.startedAt;gap.beforeId=first?.id;
    // Publish the whole delta atomically. A failed older page must not
    // advance the next retry's high-water mark.
    gap.pages.unshift(body.turns);
    if(gap.more)return true;
    const priorHead=heads.get(peer);
    if(priorHead&&gap.head&&priorHead.slice(0,16)!==gap.head.slice(0,16)){
      const response=await fetchJson('/api/messages?peer='+encodeURIComponent(peer)+'&scope=sessions&limit=40');
      const {messages,sessionStarts:starts,cutoff:boundary,hasOlder}=response.body||{};
      if(!gap.valid()||response.status!==200||!Array.isArray(messages)||messages.length>40||
        !messages.every(m=>m?.peer===peer&&Number.isSafeInteger(m.id))||
        !Array.isArray(starts)||!starts.every(Number.isFinite)||
        !(starts.length?starts.at(-1)===boundary:boundary==null))return false;
      cutoff[peer]=boundary??null;sessionStarts[peer]=starts;
      if(!showAll[peer]){
        noOlder[peer]=hasOlder===false;
        olderBefore[peer]=messages[0]?.id;
        noOlderTurns[peer]=body.hasOlder===false;
        olderTurnsBefore[peer]=first?.startedAt;
        olderTurnsBeforeId[peer]=first?.id;
      }
      mergeMessages(messages);
      gap.changed=true;
    }
  }else{
    noOlderTurns[peer] = body.hasOlder === false || (older && !body.turns.length);
    if (body.turns.length) {
      olderTurnsBefore[peer] = body.turns[0].startedAt;
      olderTurnsBeforeId[peer] = body.turns[0].id;
    }
  }
  mergeRestoredTurns(peer, gap ? gap.pages.flat() : body.turns, gap);
  return true;
}

function hasOlderHistory(peer) {
  return !noOlder[peer] || !noOlderTurns[peer];
}

async function loadOlder() {
  const peer = selectedPeer;
  if (!peer || historyLoading[peer] || loadingOlder[peer] || historyError[peer]==='denied') return;
  loadingOlder[peer] = true;
  historyError[peer] = false;
  try {
    if (!noOlder[peer]) {
      const before = olderBefore[peer];
      const { status, body } = await fetchJson('/api/messages?peer=' + encodeURIComponent(peer) +
        (compactHistory(meta)?'&limit=250':'&limit=1000') +
        (before === undefined ? '' : '&before=' + before));
      if (status === 200 && Array.isArray(body.messages)) {
        showAll[peer]=true;
        noOlder[peer] = body.hasOlder === false || !body.messages.length;
        if (body.messages.length) olderBefore[peer] = body.messages[0].id;
        mergeMessages(body.messages); // already-prefetched rows still advance the cursor
      } else if(status===401||status===403){
        historyError[peer]='denied';
        return;
      } else historyError[peer] = true;
    }
    if (!noOlderTurns[peer] && !await loadPeerTurns(peer, true)) historyError[peer] ||= true;
    if(historyError[peer]!=='denied')showAll[peer]=true;
  } catch {
    historyError[peer] = true;
  } finally {
    loadingOlder[peer] = false;
    if (selectedPeer === peer) {
      renderLog(true);

    }
  }
}

async function reconcileHistoryHead(peer,head,valid,repair){
  const job=historyFlight;
  if(job?.peer===peer){
    if(!await job.actions||!valid())return;
    const prior=heads.get(peer);
    if(historyFlight===job&&prior&&head&&prior.slice(0,16)!==head.slice(0,16)){
      // The outstanding scoped text could carry the old cutoff.
      cancelHistory();loadPeerHistory(peer);return;
    }
    // A missing hint is not evidence of rollover. Do not abort a
    // useful GET on the 650 ms timer; reconcile after its boundary.
    if(!head||!prior){
      await job.messages;
      if(!valid()||!hasHistory(peer))return;
    }
  }
  if(!head||heads.get(peer)!==head)repair();
}
function commitHistoryHead(peer,head){heads.set(peer,head)}

// A push may find a warm page that predates the reply. This read may
// fill the current scope, never reveal another session or advance paging.
async function refreshReply(peer,id,signal,valid){
  const {status,body}=await fetchJson('/api/messages?peer='+encodeURIComponent(peer)+'&scope=sessions',
    {cache:'no-store',signal,redirect:'error'});
  if(!valid()||status!==200||!body||!scopedMessages(peer,body,1000)||
    (body.cutoff??null)!==(historyCutoff(peer)??null)||!body.messages.some(m=>m.id===id&&m.dir==='in'&&!m.kind))return;
  if(mergeMessages(body.messages))renderLog(true);
}
