// ── chat history ─────────────────────────────────────────────────────────────
// Only during migration. Re-read an already visible row, never consume the
// delivery cursor or replay the other messages returned on the same page.
let outputRead=false;
function scheduleOutputRefresh(delay=1200){
  if(outputRead)return;
  outputRead=true;
  setTimeout(async()=>{
    const peer=state.selected,scope=receiptScope,generation=readGeneration;
    const valid=()=>peer&&state.selected===peer&&snapshotAllowed(scope)&&generation===readGeneration&&allowed(peer);
    let repaint=false;
    try{
      if(!valid()||pausedTab())return;
      const pending=ledgerMessages(peer).filter(m=>m.outputPending===true);
      if(!pending.length)return;
      const after=pending[0].id-1;
      const {status,body}=await fetchJson('/api/messages?peer='+encodeURIComponent(peer)+'&after='+after+'&limit=40',{cache:'no-store'});
      if(!valid()||status!==200||!Array.isArray(body?.messages)||body.messages.length>40)return;
      const through=body.hasMore?(body.nextAfter??body.messages.at(-1)?.id):Infinity;
      for(const m of pending){
        const next=body.messages.find(n=>n?.id===m.id&&n.peer===peer&&n.dir==='in'&&
          n.runtime==='codex'&&n.ts===m.ts);
        const i=state.messages.indexOf(m);
        if(i<0||next?.outputPending||(!next&&!(m.id<=through)))continue;
        state.messages[i]=next||{...m,outputPending:false};
        repaint=true;
      }
    }catch{}finally{
      outputRead=false;
      if(repaint&&valid())renderLog(true);
      if(state.selected&&ledgerMessages(state.selected).some(m=>m.outputPending))
        scheduleOutputRefresh(Math.min(delay*2,15000));
    }
  },delay);
}

function mergeMessages(list) {
  let added = 0;
  for (const m of list) {
    if (state.pending?.length && reconcilePending(m) && state.selected===m.peer) queueMicrotask(()=>renderLog(true));
    if (!m || typeof m.id !== 'number' || state.msgIds.has(m.id)) continue;
    state.msgIds.add(m.id);
    state.messages.push(m);
    if (m.id > state.lastMsgId) state.lastMsgId = m.id;
    added++;
  }
  if (added) state.messages.sort((a, b) => a.id - b.id);
  return added;
}

async function loadRecent() {
  try {
  // Seed the SSE replay
  // cursor without downloading every chat before one is selected.
  const { status, body } = await fetchJson(state.meta?.messagePage===40?'/api/messages?limit=1':'/api/messages?limit=300');
  if (status !== 200 || !Array.isArray(body.messages)) return;
  // A late prefetch can win the race with SSE. The stream will then
  // discard that id as already merged, so repaint an open chat here.
  const peer=state.selected;
  if(mergeMessages(body.messages)&&peer&&state.historyLoaded[peer]&&body.messages.some(m=>m?.peer===peer))renderLog(true);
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
  state.historyLoading[job.peer]=false;
  state.historyLoadError[job.peer]=true;
  refreshing('chat',false);
}
window.addEventListener('gate-suspend',cancelHistory);
window.addEventListener('gate-resume',()=>{
  const peer=state.selected;
  if(peer&&allowed(peer)&&!gateLocked()&&state.historyLoadError[peer])loadPeerHistory(peer);
});
function beginHistory(peer,warm){
  const scope=receiptScope,generation=readGeneration;
  const controller=warm?.controller||new AbortController(),signal=controller.signal;
  const job=historyFlight={peer,controller};
  job.valid=()=>historyFlight===job&&!signal.aborted&&state.selected===peer&&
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
  if (state.historyLoading[peer]) return;
  const job=beginHistory(peer,warm);
  state.historyLoading[peer] = true;
  refreshing('chat',true);
  state.historyLoadError[peer] = false;
  try {
  // Never use unscoped prefetch to infer the visible session boundary.
  const epoch=warm?.epoch??state.streamEpoch;
  job.messages=job.read('messages','/api/messages?peer=' + encodeURIComponent(peer) + '&scope=sessions'+(state.meta?.messagePage===40?'&limit=40':''));
  job.actions=loadPeerTurns(peer,false,null,job).catch(()=>false);
  const {status,body}=await job.messages;
  if(!job.valid())return;
  if (status !== 200 || !Array.isArray(body?.messages)) throw new Error('history unavailable');
  // Only a scoped reply proves a boundary. Gate omits null cutoff for
  // peers with no starts. Neither the global replay nor previews qualify.
  if(state.meta?.sessionFamily){
    if(!scopedMessages(peer,body,state.meta.messagePage===40?40:1000))throw new Error('invalid history scope');
    state.localScopes.set(peer,state.meta.sessionFamily);
  }
  state.sessionStarts[peer] = Array.isArray(body.sessionStarts) ? body.sessionStarts : [];
  // Граница вида — сервер посчитал её по транскриптам агента. renderLog применяет
  // её САМ ко всему state.messages: сообщения попадают туда не только отсюда, но и
  // из общего префетча loadRecent и из живого SSE — вид обязан держать контракт
  // независимо от происхождения данных (иначе старое протекает мимо фильтра).
  state.cutoff[peer] = typeof body.cutoff === 'number' ? body.cutoff : null;
  state.noOlder[peer] = body.hasOlder === false;
  state.olderBefore[peer] = body.messages[0]?.id;
  mergeMessages(body.messages);

  if(state.meta?.recoverPage===40 && !state.recovery.has(peer)){
    state.recovery.set(peer,{epoch,id:body.messages.at(-1)?.id||0});
    recoverChat(peer);
  }
  if(body.messages.length){
    state.historyLoaded[peer]=true;
    if(state.selected===peer)renderLog();
  }
  if(!await job.actions)throw new Error('turn history unavailable');
  if(!job.valid())return;
  state.historyLoaded[peer]=true;
  } catch {
    if(historyFlight===job)state.historyLoadError[peer] = true;
  } finally {
    if(historyFlight!==job)return;
    historyFlight=null;
    job.controller.abort();
    state.historyLoading[peer] = false;
    if(typeof scheduleWarm==='function')scheduleWarm();
    if (state.selected === peer) renderLog();
  }
}

// История ХОДОВ (правка владельца): завершённые блоки работы приходят с сервера —
// он их собирает и хранит, поэтому лента с блоками восстанавливается после Cmd+R,
// а не живёт только в пределах вкладки.
function restoreTurn(t){
  return {
    key: t.id, seq: 0, peer: t.peer, runtime: t.runtime || '',
    startedAt: t.startedAt, afterId: t.afterId, awaitingOwnMsg: false,
    inbound: t.inbound || null, inboundOpen: false,
    steps: (t.steps || []).map(s => ({ ...s, open: false })),
    byCall: Object.create(null), tokens: t.tokens,
    live: false, durationMs: t.durationMs, bodiesTrimmed: !!t.bodiesTrimmed,
  };
}
// Use the new sizes only as a negotiated pair. An old gateway accepts
// exactly 1000/200, not arbitrary smaller limits.
function compactHistory(meta){
  return meta?.olderMessagePage===250&&meta.olderTurnPage===50;
}
async function loadPeerTurns(peer, older, gap, initial) {
  const before = gap ? gap.before : state.olderTurnsBefore[peer];
  const query = older ? (compactHistory(state.meta)?'&limit=50':'&limit=200') + (before === undefined ? '' : '&before=' + before +
    '&beforeId=' + encodeURIComponent(gap?.beforeId || state.olderTurnsBeforeId[peer] || '')) : '&scope=sessions'+(state.meta?.turnPage===12?'&limit=12':'');
  const path='/api/turns?peer=' + encodeURIComponent(peer) + query;
  const { status, body } = await (initial?initial.read('turns',path):fetchJson(path));
  if(initial&&!initial.valid())return false;
  if(status===401||status===403){
    if(gap)gap.denied=true;
    else if(older)state.historyError[peer]='denied';
    return false;
  }
  if (status !== 200 || !Array.isArray(body?.turns)) return false;
  if(initial&&state.meta?.turnPage===12&&!scopedTurns(peer,body))return false;
  if(!older&&/^[a-f0-9]{32}$/.test(body.head)){
    if(gap)gap.head=body.head;else state.heads?.set(peer,body.head);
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
    const priorHead=state.heads?.get(peer);
    if(priorHead&&gap.head&&priorHead.slice(0,16)!==gap.head.slice(0,16)){
      const response=await fetchJson('/api/messages?peer='+encodeURIComponent(peer)+'&scope=sessions&limit=40');
      const {messages,sessionStarts,cutoff,hasOlder}=response.body||{};
      if(!gap.valid()||response.status!==200||!Array.isArray(messages)||messages.length>40||
        !messages.every(m=>m?.peer===peer&&Number.isSafeInteger(m.id))||
        !Array.isArray(sessionStarts)||!sessionStarts.every(Number.isFinite)||
        !(sessionStarts.length?sessionStarts.at(-1)===cutoff:cutoff==null))return false;
      state.cutoff[peer]=cutoff??null;state.sessionStarts[peer]=sessionStarts;
      if(!state.showAll[peer]){
        state.noOlder[peer]=hasOlder===false;
        state.olderBefore[peer]=messages[0]?.id;
        state.noOlderTurns[peer]=body.hasOlder===false;
        state.olderTurnsBefore[peer]=first?.startedAt;
        state.olderTurnsBeforeId[peer]=first?.id;
      }
      mergeMessages(messages);
      gap.changed=true;
    }
  }else{
    state.noOlderTurns[peer] = body.hasOlder === false || (older && !body.turns.length);
    if (body.turns.length) {
      state.olderTurnsBefore[peer] = body.turns[0].startedAt;
      state.olderTurnsBeforeId[peer] = body.turns[0].id;
    }
  }
  const live = liveTurn(peer);
  const restored = (gap?gap.pages.flat():body.turns).map(restoreTurn);
  // Живой ход (из SSE-replay) не трогаем — он ещё не записан на диск. Ключи живого
  // и durable — ОДНО пространство id (turnId = id записи): ход, успевший кончиться
  // и записаться, приходит в restored под тем же ключом — durable-истина побеждает.
  const merged = new Map((state.turns[peer] || []).map(t => [t.key, t]));
  for (const t of restored) {
    const prior=merged.get(t.key);
    if(gap){
      if(prior&&!prior.live&&!prior.incomplete)continue;
      gap.changed=true;
    }
    if(prior){
      // A first load of "older" after an initially empty session can
      // include the entire just-completed turn. Treat that overlap just
      // like gap repair, keeping only disclosures with the same grant.
      t.groups=prior.groups;t.openBlocks=prior.openBlocks;
      // Never transfer a reader's open choice to another grant or to a
      // different message that has taken the old step's position.
      const sameIap=(a,b)=>a&&b&&a.messageId===b.messageId&&a.from===b.from&&a.label===b.label&&
        a.at===b.at&&a.body===b.body&&a.input===b.input;
      t.inboundOpen=!!prior.inboundOpen&&sameIap(t.inbound,prior.inbound);
      for(const [i,s] of t.steps.entries()){
        if(s.kind!=='inbound'&&!s.outbound)continue;
        const old=prior.steps?.[i];
        if(old?.open&&sameIap(s,old))s.open=true;
      }
      for(const d of [...disclosures.values()])if(d.t===prior){
        const step=t.steps.find(s=>s.detailId&&s.detailId===d.s.detailId&&s.tool===d.s.tool);
        if(!step||step.messageId!==d.s.messageId||d.s.outbound&&d.s.open&&!step.open){dropDetail(d);continue}
        disclosures.delete(d.s);
        d.t=t;d.s=step;
        disclosures.set(step,d);
      }
      t.pauseIap=prior.pauseIap;t.expiredIap=prior.expiredIap;
    }
    merged.set(t.key,t);
  }
  if (live && !merged.has(live.key)) merged.set(live.key, live);
  state.turns[peer] = [...merged.values()].sort((a, b) => a.startedAt - b.startedAt);
  return true;
}

function hasOlderHistory(peer) {
  return !state.noOlder[peer] || !state.noOlderTurns[peer];
}

async function loadOlder() {
  const peer = state.selected;
  if (!peer || state.historyLoading[peer] || state.loadingOlder[peer] || state.historyError[peer]==='denied') return;
  state.loadingOlder[peer] = true;
  state.historyError[peer] = false;
  try {
    if (!state.noOlder[peer]) {
      const before = state.olderBefore[peer];
      const { status, body } = await fetchJson('/api/messages?peer=' + encodeURIComponent(peer) +
        (compactHistory(state.meta)?'&limit=250':'&limit=1000') +
        (before === undefined ? '' : '&before=' + before));
      if (status === 200 && Array.isArray(body.messages)) {
        state.showAll[peer]=true;
        state.noOlder[peer] = body.hasOlder === false || !body.messages.length;
        if (body.messages.length) state.olderBefore[peer] = body.messages[0].id;
        mergeMessages(body.messages); // already-prefetched rows still advance the cursor
      } else if(status===401||status===403){
        state.historyError[peer]='denied';
        return;
      } else state.historyError[peer] = true;
    }
    if (!state.noOlderTurns[peer] && !await loadPeerTurns(peer, true)) state.historyError[peer] ||= true;
    if(state.historyError[peer]!=='denied')state.showAll[peer]=true;
  } catch {
    state.historyError[peer] = true;
  } finally {
    state.loadingOlder[peer] = false;
    if (state.selected === peer) {
      renderLog(true);

    }
  }
}
