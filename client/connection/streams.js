import { loadApprovals } from '../approvals/approvals.js';
import { gateLocked } from './gate.js';
import { allowed } from './profile.js';
import { refreshing } from './refresh.js';
import { recovered, retryRead, watchSource } from './retries.js';
import { fetchJson } from './transport.js';
import { livePreview, requestPreviews } from '../fleet/previews.js';
import { scheduleSnapshotRefetch } from '../fleet/snapshot.js';
import { appendLive } from '../history/append.js';
import { inbox } from '../history/inbox.mjs';
import { lastMsgId } from '../history/journal.js';
import { mergeMessages } from '../history/pages.js';
import { renderLog } from '../history/reconcile.js';
import { selectedPeer } from '../navigation/select.js';
import { loadNotices } from '../notices/notices.js';
import { receiptScope } from '../receipts/vault.js';
import { reconnectStalledActivity } from '../turns/stream.js';
import { $ } from '../ui/dom.js';
export { connectFleetEvents, connectStream, hasRecovery, recoverChat, recoveryFailed, seedRecovery, stopStreams, streamEpoch };

// ── live streams ─────────────────────────────────────────────────────────────
// Надёжность live (правка владельца, приоритет 1): сервер шлёт видимый `event: hb`
// каждые 25с и replay по ?after=/Last-Event-ID; клиентский watchdog принудительно
// переподключается, если поток молчит >70с (полуоткрытое зависание туннеля browser
// сам не видит), а replay+дедуп по id закрывают пропуски без refresh.
let streamEpoch=0;
const recovery=new Map();
function seedRecovery(peer,epoch,id){recovery.set(peer,{epoch,id})}
function hasRecovery(peer){return recovery.has(peer)}
function recoveryFailed(peer){return recovery.get(peer)?.failed}
// A global stream cursor (or late POST response) cannot prove that this
// peer's rows were replayed. Sweep only stale, opened chats from a contiguous
// scoped checkpoint. No reads on normal selection of an up-to-date chat.
async function recoverChat(peer,background=false){
  const cursor=recovery.get(peer), epoch=streamEpoch, scope=receiptScope;
  const valid=()=>epoch===streamEpoch && scope===receiptScope && selectedPeer===peer &&
    !gateLocked() && allowed(peer) && !!$('log');
  if(!cursor || cursor.epoch===epoch || cursor.busy===epoch || !valid())return;
  cursor.busy=epoch;
  // The stream can open well before its missing rows arrive. Keep the
  // shared delayed indicator through this read, not just the handshake.
  if(!background)refreshing('catchup',true);
  try{
    // At most one full retained window, even if a producer outpaces us.
    for(let page=0;page<125;page++){
      const result=await fetchJson('/api/messages?peer='+encodeURIComponent(peer)+'&after='+cursor.id+'&limit=40',{cache:'no-store'});
      if(!valid())return;
      if(!result.status||result.status===408||result.status===429||result.status>=500){
        refreshing('catchup',true);
        retryRead('catchup',()=>{if(selectedPeer===peer)recoverChat(peer)});
        return;
      }
      const rows=result.body?.messages, more=result.body?.hasMore;
      let last=cursor.id;
      if(result.status!==200 || typeof more!=='boolean' || !Array.isArray(rows) || rows.length>40)break;
      for(const row of rows){
        if(row?.peer!==peer || !Number.isSafeInteger(row.id) || row.id<=last)throw Error('Invalid recovery page');
        last=row.id;
      }
      const next=result.body.nextAfter??last;
      if(!Number.isSafeInteger(next)||next<last||(more && next<=cursor.id))break;
      const added=mergeMessages(rows);

      cursor.id=next;
      if(!more){
        cursor.epoch=epoch;
        recovered('catchup');
        refreshing('catchup',false);
      }
      if(added || cursor.failed){cursor.failed=false;renderLog(true)}
      if(!more)return;
    }
  }catch{}
  finally{
    if(cursor.busy===epoch){
      delete cursor.busy;
      if(!valid() && selectedPeer===peer)refreshing('catchup',false);
    }
  }
  if(valid()){
    refreshing('catchup',false);
    cursor.failed=true;renderLog(true);
  }
}
let esStream = null;
let lastStreamEventAt = 0;
function connectStream() {
  if (gateLocked()) return;
  if (esStream) { try { esStream.close(); } catch {} esStream = null; }
  const cursor=inbox.replayAfter(!streamEpoch)||lastMsgId;
  const after = cursor>0?'?after='+cursor:'';
  refreshing('dotStream',true);
  const es = new EventSource('/api/stream' + after);
  esStream = es;
  watchSource('messages',es,()=>esStream===es,connectStream);
  lastStreamEventAt = Date.now();
  es.onopen = () => {
    if(es!==esStream || gateLocked())return;
    if(streamEpoch)requestPreviews();
    streamEpoch++;
    if(selectedPeer)recoverChat(selectedPeer);
    setLink('dotStream', 'linkStream', 'chat stream', 'on'); lastStreamEventAt = Date.now(); };
  es.onerror = () => {if(es===esStream)setLink('dotStream','linkStream','chat stream','off')};
  es.addEventListener('hb', () => { lastStreamEventAt = Date.now(); });
  es.addEventListener('message', ev => {
    lastStreamEventAt = Date.now();
    if(es!==esStream || gateLocked())return;
    try {
      const m=JSON.parse(ev.data);
      inbox.receive(m,true);
      livePreview(m);
      appendLive(m);
      const cursor=recovery.get(m.peer);
      if(cursor?.epoch===streamEpoch && Number.isSafeInteger(m.id))cursor.id=Math.max(cursor.id,m.id);
    } catch {}
  });
}

const STREAM_STALL_MS = 70_000;
setInterval(() => {
  const now = Date.now();
  if (esStream && now - lastStreamEventAt > STREAM_STALL_MS) {
    setLink('dotStream', 'linkStream', 'chat stream', 'off'); // поток замолчал — это обрыв, не подключение
    connectStream();
  }
  reconnectStalledActivity(now,STREAM_STALL_MS);
}, 15_000);

// Индикатор канала: серый «connecting» до первого onopen, зелёный — открыт,
// красный — только по onerror (реальный обрыв). Красный до подключения сообщал
// «нет связи» без доказательства отказа (приёмка Бориса 18.10).
function setLink(dotId, linkId, label, st) {
  if(dotId==='dotStream'||dotId==='dotFleet')refreshing(dotId,st!=='on');
  const d = $(dotId);
  d.classList.toggle('conn', st === 'conn');
  d.classList.toggle('on', st === 'on');
  $(linkId).title = label + ' — ' + (st === 'on' ? 'connected' : st === 'conn' ? 'connecting…' : 'disconnected');
}

let fleetStream;
function connectFleetEvents() {
  if (gateLocked()) return;
  fleetStream?.close();
  setLink('dotFleet','linkFleet','fleet events','conn');
  const es = fleetStream = new EventSource('/api/fleet/events');
  watchSource('events',es,()=>fleetStream===es,connectFleetEvents);
  const refresh=()=>{if(es===fleetStream)scheduleSnapshotRefetch()};
  es.onopen = () => { if(es!==fleetStream)return;setLink('dotFleet', 'linkFleet', 'fleet events', 'on'); scheduleSnapshotRefetch(); loadNotices(); };
  es.onerror = () => {if(es===fleetStream)setLink('dotFleet','linkFleet','fleet events','off')};
  es.onmessage = refresh;
  for (const kind of ['turn-started','turn-ended','wake','supervise','stopped','started','delivery','attach','attach-end',
                      'hosted-deliver','session-exit','topic-note','ephemeral-drain']) {
    es.addEventListener(kind, refresh);
  }
  // Approval-события ядра: очередь живёт в брокере — перечитываем её у него,
  // а не строим свою копию из событий (событие не несёт полного content).
  for (const kind of ['approval-request', 'approval-resolved']) {
    es.addEventListener(kind, () => { refresh(); loadApprovals(); });
  }
  // Доска notices ядра — тоже читаем у него, а не собираем из событий (§4).
  es.addEventListener('notice-cleared', () => { loadNotices(); });
  es.addEventListener('notice-raised', () => { refresh(); loadNotices(); });
}

function stopStreams(){
  esStream?.close();
  fleetStream?.close();
}
