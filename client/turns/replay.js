// Ход по его СЕРВЕРНОЙ идентичности (turnId = id durable-записи). Ищем с конца:
// нужный ход почти всегда последний.
function turnById(peer, id) {
  const arr = state.turns[peer] || [];
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i].key === id) return arr[i];
  return null;
}

// ИДЕНТИЧНОСТЬ хода — с сервера (e.turnId), доставка — at-least-once: ринг движка
// реплеится на каждый (ре)коннект SSE, включая реплей УЖЕ ЗАВЕРШЁННОГО хода (окно
// «ход кончился, следующий не начался» — ринг чистится только следующим стартом).
// Клиент сходится по id, а не гадает по «последнему живому»: повторный ход НЕ
// создаёт второй объект. Регресс 17.07: каждый вход владельца в чат в этом окне
// плодил полную копию хода — на экране его ход ×3, куски вперемешку («не в одном
// свертке все и дублируется»). Дубль теперь непредставим по построению.
function handleActivity(e) {
  if(gateLocked())return;
  const peer = e.peer;
  const arr = turnsFor(peer);
  const known = e.turnId ? turnById(peer, e.turnId) : null;
  // A watcher sends the same sequence on reconnect (possibly a suffix
  // without turn-start). An actual rebind has a different start event.
  const ordered=Number.isSafeInteger(e.seq)&&e.seq>0;
  if(ordered&&known?.live&&e.seq<=known.lastSeq&&
    (e.kind!=='turn-start'||(e.seq===known.startSeq&&e.ts===known.startTime)))return;
  if (e.kind === 'turn-start') {
    // Rebinding rewrites the replay ring. A first-time subscriber sees
    // the new emission time, but the server's peer:epoch is unchanged.
    const emitted=Date.parse(e.ts)||Date.now();
    const epoch=typeof e.turnId==='string'&&e.turnId.startsWith(peer+':')?e.turnId.slice(peer.length+1):'';
    const fresh = {
      startSeq:e.seq,startTime:e.ts,lastSeq:e.seq,
      key: e.turnId || 't' + (turnSeq + 1), seq: ++turnSeq, peer, runtime: e.runtime || '',
      startedAt: /^[1-9]\d{12}$/.test(epoch)&&Number(epoch)<=emitted?Number(epoch):emitted,
      // Место хода в хронологии: сразу за последним сообщением пира. Если своё
      // сообщение ещё не подтверждено (гонка verdict/turn-start) — привяжемся к
      // нему, как только оно запишется: ход отвечает именно на него.
      afterId: turnAnchorFrom(e, maxMsgIdFor(peer)),
      awaitingOwnMsg: activeAttempt(peer),
      inbound: null, inboundOpen: false,
      steps: [], byCall: Object.create(null), tokens: null,
      live: true, durationMs: 0,
    };
    // Легаси-события без идентичности (не должно случаться — клиент и сервер один
    // процесс, но SSE переживает деплой): прежняя эвристика «последний живой».
    // ТОЛЬКО для событий без id: ход с НОВЫМ id — новый ход, а не замещение чужого.
    const prev = known || (!e.turnId ? liveTurn(peer) : null);
    if (prev && prev.live) {
      // Повторный turn-start ТОГО ЖЕ живого хода: rebind движка (пересборка по
      // живому транскрипту) либо SSE-реплей после реконнекта. Пересобираем НА
      // МЕСТЕ, второй объект не плодим; начало хода — истинное, прежнее.
      fresh.key = prev.key;
      fresh.startedAt = prev.startedAt;
      fresh.groups=prev.groups;fresh.openBlocks=prev.openBlocks;
      fresh.expiredIap = prev.expiredIap;
      fresh.pauseIap = prev.pauseIap;
      arr[arr.indexOf(prev)] = fresh;
    } else if (prev) {
      // Реплей уже ЗАВЕРШЁННОГО хода: он запечатан (живым стримом или durable) —
      // истина уже в ленте, реплей молча гасим (как и все его события ниже).
      return;
    } else {
      // Действительно новый ход. Другой ход пира, зависший живым (пропущенный
      // turn-end: разрыв SSE, рестарт сервера посреди хода), — запечатать: двух
      // живых ходов у пира не бывает, его durable-истина догонит при загрузке.
      for (const t of arr) if (t.live) { t.live = false; t.incomplete = true; }
      arr.push(fresh);
    }
    if (peer === state.selected) renderLog(!followTail);
    return;
  }
  // Событие запечатанного хода = реплей уже показанной истории — молча гасим.
  if (known && !known.live) return;
  let t = known || (!e.turnId ? liveTurn(peer) : null);
  if (!t) { // события без своего turn-start (подключились посреди хода)
    handleActivity({ kind: 'turn-start', peer, ts: e.ts, runtime: '', turnId: e.turnId });
    t = e.turnId ? turnById(peer,e.turnId) : liveTurn(peer);
    if (!t || !t.live) return;
  }
  if(ordered)t.lastSeq=e.seq;
  if(e.kind==='thinking')return; // presence advances replay identity; there is no thinking row
  if (e.kind === 'inbound') {
    // Конверт-причина хода: кто дёрнул пира и о чём. Кладём на ход целиком —
    // рендерится шапкой-причиной (◂ from) + разворачиваемой карточкой конверта.
    if(t.inboundOpen&&(t.inbound?.messageId!==e.messageId||t.inbound?.from!==e.from||
        t.inbound?.body!==e.body))t.inboundOpen=false;
    t.inbound = {
      messageId:e.messageId, at:e.at, from: e.from, fromRuntime: e.fromRuntime, fromIntelligence: e.fromIntelligence,
      sentAt: e.sentAt, topic: e.topic, body: e.body,
      bodyTruncated: !!e.bodyTruncated, attachments: e.attachments || [],
    };
    queueTurnPaint(t);
    return;
  }
  if (e.kind === 'inbound-step') {
    // Входящий IAP ПОСРЕДИ хода: пиру ответили, пока он работал. Шаг ленты хода
    // на своём месте по времени; вид — тот же конверт, что и причина в шапке
    // (владелец: «должно быть всё видно в истории», дизайн оставить как есть).
    t.steps.push({
      kind: 'inbound', messageId:e.messageId, at: e.at, from: e.from, fromRuntime: e.fromRuntime,
      fromIntelligence: e.fromIntelligence, sentAt: e.sentAt, topic: e.topic,
      body: e.body, bodyTruncated: !!e.bodyTruncated, attachments: e.attachments || [], open: false,
    });
    queueTurnPaint(t);
    return;
  }
  if (e.kind === 'text') {
    // Реплика агента встаёт в ленту хода на своё место, рядом с действиями.
    if(typeof e.text!=='string'||!e.text.trim())return;
    t.steps.push({kind:'text',at:e.at,text:e.text,textTruncated:!!e.textTruncated,open:false,
      seq:ordered?e.seq:undefined,phase:['commentary','final_answer','helper'].includes(e.phase)?e.phase:undefined});
    queueTurnPaint(t);
    return;
  }
  if (e.kind === 'tool') {
    const s = { tool: e.tool, at: e.at, open: false, mcpServer:e.mcpServer, mcpTool:e.mcpTool };
    for(const k of ['webAction','webTitleId','actionName','appName','actionKinds'])if(e[k])s[k]=e[k];
    if(e.detailId)s.detailId=e.detailId;
    if(e.messageId)s.messageId=e.messageId;
    s.completed=e.completed;s.scriptCompleted=e.scriptCompleted;
    if(e.isError)s.isError=true;
    if (e.outcome) Object.assign(s, { outcome: e.outcome, outbound: e.outbound,
      isError: e.isError, output: e.output, outputTruncated: e.outputTruncated });
    if (e.label !== undefined) s.label = e.label;
    if (e.input !== undefined) { s.input = e.input; s.inputTruncated = !!e.inputTruncated; }
    if (e.outbound && e.callId && t.byCall[e.callId]) {
      const request = t.byCall[e.callId];
      const prior=disclosures.get(request);
      if(prior)dropDetail(prior);
      // A receipt may replace a generic invocation. Opening that tool
      // never authorizes a read of a newly attached message grant.
      const keepOpen=request.open&&request.outbound&&request.messageId===s.messageId&&
        request.label===s.label&&request.input===s.input;
      Object.assign(request,s,{at:request.at,open:!!keepOpen,messageId:s.messageId,detailId:s.detailId});
      queueTurnPaint(t);
      return;
    }
    if (e.callId) { s.callId = e.callId; t.byCall[e.callId] = s; }
    t.steps.push(s);
    queueTurnPaint(t);
    return;
  }
  if (e.kind === 'tool-result') {
    const s = e.callId ? t.byCall[e.callId] : null;
    if (!s) return;
    const card=disclosures.get(s)?.card;
    s.completed=true;s.scriptCompleted=e.scriptCompleted;
    s.output = e.output;
    s.outputTruncated = !!e.outputTruncated;
    s.isError = !!e.isError;
    queueTurnPaint(t);
    if(card?.isConnected&&usableDetail())disclose(card,s,t,true);
    return;
  }
  if (e.kind === 'tokens') { t.tokens = e.tokens; queueTurnPaint(t,true); return; }
  if (e.kind === 'turn-end') {
    // Only a live → sealed transition in this chat, never fleet noise,
    // token updates or a replay of an already recorded turn.
    if(known&&peer===state.selected&&!document.hidden&&['codex','claude'].includes(t.runtime)){
      clearTimeout(limitAfterTurn);
      limitAfterTurn=setTimeout(()=>{
        if(peer===state.selected&&!document.hidden&&!localOnly())loadLimits();
      },300);
    }
    t.live = false;
    t.durationMs = e.durationMs;
    if (e.tokens) t.tokens = e.tokens;
    if(Number.isSafeInteger(e.finalSeq)&&e.finalSeq>0&&ordered&&e.finalSeq<e.seq){
      const final=t.steps.find(s=>s.kind==='text'&&s.seq===e.finalSeq);
      if(final&&!final.phase&&!final.textTruncated)final.phase='final_answer';
    }
    queueTurnPaint(t);
    return;
  }
}

// One live clock on the single disclosure control, even across messages.
setInterval(() => {
  if (!state.selected) return;
  const t = liveTurn(state.selected);
  if (!t) return;
  const node=chatLog.querySelector('.turn.live[data-turn="'+CSS.escape(t.key)+'"] .tinfo');
  if(node){const info=turnInfo(t,null,true);if(node.textContent!==info)node.textContent=info}
}, 1000);
