export { stepTime, ledgerEvents, turnAnchorFrom };
// Якорь хода — ИЗ СЕРВЕРА. Он единственный видит durable-стор целиком; наш
// локальный расчёт (maxMsgIdFor) знает лишь загруженное и в гонке «SSE-replay
// обогнал загрузку истории» даёт 0 → ход всплывает в НАЧАЛО ленты (регресс
// порядка 16.07: сервер писал afterId=116, клиент рисовал ход выше сообщений
// 115 и 116). Локальный расчёт остаётся ТОЛЬКО запасным — на события без якоря.
function turnAnchorFrom(e, fallback) {
  return typeof e.afterId === 'number' ? e.afterId : fallback;
}

// ПОРЯДОК ЛЕНТЫ — один инвариант владельца: «вся история должна быть
// последовательная». Лента есть хронология СОБЫТИЙ по времени: входящие сообщения,
// исходящие сообщения, действия, реплики. Не список случаев — правило.
//
// Ход НЕ атомарен и единицей сортировки НЕ является. Пир отправил ответ и продолжил
// работать → шаги до отправки стоят выше пузыря, после — ниже, потому что так было
// во времени. Разрыв блока не запрограммирован отдельно — он ВЫТЕКАЕТ из сортировки
// по времени; ход без исходящих не разрывается ровно по той же причине.
//
// Прежние две попытки (якорь-ход, якорь-шаг) закрывали по одному наблюдённому
// случаю и оба раза оставляли дефект: перечисление всегда неполно.

/** Истинное время шага. Записи до 0.17.0 времени не несут — откатываемся на старт
 *  хода + индекс, чтобы порядок ВНУТРИ хода остался тем же, что был. */
function stepTime(t, s, i) {
  return typeof s.at === 'number' ? s.at : (t.startedAt || 0) + i;
}

/** Все события ленты, строго по времени. Шаги — самостоятельные события, а не
 *  содержимое блока: блоки собираются ПОСЛЕ сортировки, из подряд идущих шагов. */
function ledgerEvents(msgs, turns) {
  const ev = [];
  for (const m of msgs) ev.push({ kind: 'msg', ref: m.id, t: Date.parse(m.ts) || 0, seq: 0 });
  for (const t of turns) {
    // A trusted receipt is an event, not a heading on the first action:
    // another message may have arrived between those two instants.
    const cause=t.inbound&&!t.inbound.legacyIap?t.inbound:null;
    if (cause || !t.steps.length) {
      const at=Number.isSafeInteger(cause?.at)?cause.at:t.startedAt||0;
      ev.push({ kind: 'step', turn: t, step: null, idx: -1, t: at, seq: t.seq || 0 });
    }
    t.steps.forEach((s, i) => ev.push({ kind: 'step', turn: t, step: s, idx: i, t: stepTime(t, s, i), seq: t.seq || 0 }));
  }
  // При равном времени: сообщение раньше шага (пузырь появляется от send_to_peer —
  // шаг его породил, но встык читается «отправил → дальше»), затем по seq/idx.
  return ev.sort((x, y) => x.t - y.t || (x.kind === 'msg' ? 0 : 1) - (y.kind === 'msg' ? 0 : 1) || x.seq - y.seq || x.idx - y.idx);
}
