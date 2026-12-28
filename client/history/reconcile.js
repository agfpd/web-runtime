const paintedRows = new WeakMap();
function renderLog(keepScroll,reuse) {
  // A structural render already consumes all accepted activity, including
  // a turn finished just before its message, rebind or peer switch.
  cancelTurnPaint();
  const same=chatLog.dataset.peer===state.selected;
  if(same)syncReading();
  else {refreshing('catchup',false);chatLog.dataset.peer=state.selected||'';readingAnchor=null;followTail=true;$('latest').hidden=true}
  const log = $('log');
  const sel = state.selected;
  refreshing('chat',!!sel&&state.historyLoading[sel]);
  if (!sel) { clearIap();log.innerHTML = '<div id="empty">select a peer to chat</div>'; return; }
  // Пока границы сессии не знаем — не рисуем ничего: иначе на миг протекло бы
  // раннее из общего префетча (ровно та утечка, что чиним). Запрос локальный, мс.
  if (!state.historyLoaded[sel]) {
    clearIap();
    log.innerHTML = '';
    log.insertAdjacentHTML('beforeend',state.pending.filter(p=>p.peer===sel).map(renderPending).join(''));
    attachLocalPhotos();return;
  }
  // Границу вида применяет САМ вид — ко всему, что лежит в state.messages, откуда
  // бы оно ни пришло (сессионный запрос, общий префетч loadRecent, живой SSE).
  const all = state.messages.filter(m => m.peer === sel);
  const cutoff = state.showAll[sel] ? null : state.cutoff[sel];
  const rows = ledgerMessages(sel); // тот же источник, что у точечного патча
  if(rows.some(m=>m.outputPending))scheduleOutputRefresh();
  const hiddenByCutoff = all.length - rows.length;
  const pend = state.pending.filter(p => p.peer === sel);
  // Кнопка нужна, если раннее есть где угодно: скрыто границей ИЛИ лежит на диске.
  let older='';
  if(!state.historyLoading[sel]&&!state.historyLoadError[sel]){
    if(state.historyError[sel]==='denied')older='<button id="older" disabled>История недоступна · обновите страницу</button>';
    else if((!state.showAll[sel]&&hiddenByCutoff>0)||hasOlderHistory(sel))
      older='<button id="older">'+(state.historyError[sel]?'Не удалось загрузить историю · повторить':'Показать предыдущее')+'</button>';
    // At scrollTop zero removing the control would require negative scroll.
    else if(state.showAll[sel])older='<div class="history-start">Начало истории</div>';
  }
  // Лента = сообщения И блоки ходов в одной хронологии (правка владельца п.4):
  // ход стоит на СВОЁМ месте — сразу за сообщением, на которое отвечает (afterId),
  // и остаётся там навсегда; завершённые ходы не исчезают и не срываются вниз.
  const starts = (state.sessionStarts[sel] || []).slice().sort((a, b) => a - b);
  const marked = new Set();
  const msgHtml = new Map(), dividers=new Map(),byId=new Map();
  for (const m of rows) {
    let divider = '';
    const at = Date.parse(m.ts);
    for (const st of starts) {
      if (!marked.has(st) && at >= st) {
        marked.add(st);
        divider = '<div class="sdiv"><span>Сеанс · ' + fmtTs(new Date(st).toISOString()) + '</span></div>';
      }
    }
    if(divider)dividers.set(m.id,divider);
    if(plainRow(m))byId.set(m.id,m);
    const saved=reuse?.get(m.id);
    msgHtml.set(m.id,saved&&rowSource.get(saved)===m?paintedRows.get(saved):renderMessage(m,false));
  }
  const turnsShown = (state.turns[sel] || []).filter(
    t => !(typeof cutoff === 'number' && t.startedAt < cutoff), // сессионный вид
  );
  // Порядок — единым чистым правилом (ledgerOrder: хронология событий), запиненным тестом.
  const items = workBlocks(ledgerOrder(rows, turnsShown));
  // Message order is stable even when turns arrive late. Keep exact matches
  // connected throughout: removing and reinserting an image loses the click
  // and restarts lazy layout. Never keep pending rows or private turn DOM.
  const stable=new Map(),blockMarkup=new Map();
  const covers=[];
  for(const item of items)if(item.kind!=='msg')blockMarkup.set(item.ref,renderTurnHtml(item));
  if(same)for(const row of log.children){
    if(row.matches('.optimistic.with-album'))covers.push(row);
    const id=Number(row.dataset.row);
    if(msgHtml.has(id) && paintedRows.get(row)===msgHtml.get(id))stable.set(id,row);
    const ref=row.dataset.block;
    if(ref&&blockMarkup.has(ref)){
      updateBlock(row,blockMarkup.get(ref));
      stable.set(ref,row);
    }
  }
  let cursor=log.firstElementChild, gap=older;
  function spliceUntil(stop){
    while(cursor && cursor!==stop){
      const next=cursor.nextElementSibling;
      cursor.remove();cursor=next;
    }
    if(gap){
      if(stop)stop.insertAdjacentHTML('beforebegin',gap);
      else log.insertAdjacentHTML('beforeend',gap);
      gap='';
    }
    cursor=stop?.nextElementSibling;
  }
  for(const item of items){
    const msg=item.kind==='msg',html=(msg?msgHtml:blockMarkup).get(item.ref);
    const row=stable.get(item.ref),saved=reuse?.get(item.ref);
    if(msg)gap+=dividers.get(item.ref)||'';
    if(row?.parentElement===log)spliceUntil(row);
    else if(saved&&(msg?paintedRows:paintedBlocks).get(saved)===html){
      spliceUntil(null);
      log.append(saved);
    }else gap+=html;
  }
  if(!items.length && !pend.length)gap+='<div class="sysnote">no messages with ' + esc(sel) + ' yet</div>';
  gap+=pend.map(renderPending).join('');
  spliceUntil(null);
  for(const previous of covers){
    const m=rows.find(x=>x.dir==='out'&&x.chatId===previous.dataset.chatId);
    if(m)keepTiles(previous,log.querySelector('.msg[data-row="'+m.id+'"]'),m);
  }
  if(!same&&sentCovers.size)for(const m of rows){
    if(m.dir==='out'&&(m.photos||m.files))keepTiles(null,log.querySelector('.msg[data-row="'+m.id+'"]'),m);
  }
  for(const row of log.querySelectorAll(':scope > .turn')){
    const html=blockMarkup.get(row.dataset.block);
    if(html)paintedBlocks.set(row,html);
  }
  attachLocalPhotos();
  for(const row of log.querySelectorAll(':scope > [data-row],:scope > .pending')) {
    groupRow(row);
    const id=Number(row.dataset.row);
    if(!paintedRows.has(row) && msgHtml.has(id))paintedRows.set(row,msgHtml.get(id));
    if(byId.has(id))rowSource.set(row,byId.get(id));
  }

  if(state.recovery.get(sel)?.failed){
    const retry=document.createElement('button');
    retry.textContent='Последние сообщения недоступны · повторить';
    retry.onclick=()=>recoverChat(sel);
    log.append(retry);
  }
  const olderBtn = document.getElementById('older');
  if (olderBtn) {
    // Раскрыть раннее = снять границу вида для этого пира + догрузить с диска то,
    // чего ещё нет локально. Ничего не удалялось — старое просто было за границей.
    olderBtn.addEventListener('click', () => {
      loadOlder();
    });
  }
  reconcileIap();
  preserveReading();
  // Пересборки живого блока через SSE-replay здесь БОЛЬШЕ НЕТ: ходы лежат в
  // состоянии и отрисовываются вместе с сообщениями — блок не срывается вниз и
  // не мигает при каждой перерисовке (корень п.4/п.5 круга №4).
}
