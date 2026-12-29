import { transferDisclosures } from './disclosure.js';
export { adoptTurns, anchorReplyTurn, inboundFilesFor, liveTurn, mergeRestoredTurns, peerTurns, restoreTurn, startLiveTurn, turnById };

// ── activity: ходы работы в ЛЕНТЕ (правки владельца п.4/п.5) ───────────────────
// Корень прежних «дёрганий» и потери истории: блоки ходов жили ТОЛЬКО в DOM, а
// renderLog перерисовывает #log из сообщений — каждая перерисовка стирала их,
// и живой блок пересобирался повторным SSE-replay (мигание). Теперь ход — часть
// СОСТОЯНИЯ: завершённые остаются в ленте на своих местах, живой патчится точечно.
const turns = Object.create(null);
const noTurns = Object.freeze([]);
// Membership and order are immutable between updates. Each turn keeps
// its identity so incoming steps and open detail jobs refer to the same row.
function peerTurns(peer) { return turns[peer] || noTurns; }
// IAP file references live only as long as their owning turn. A negative
// reference never addresses the Web message journal or acknowledges a send.
function inboundFilesFor(peer,mid){
  if(!Number.isSafeInteger(mid)||mid>=0)return;
  for(const t of peerTurns(peer)){
    if(t.inbound?.fileRef===mid)return t.inbound.files;
    for(const s of t.steps)if(s.kind==='inbound'&&s.fileRef===mid)return s.files;
  }
}
function adoptTurns(peer,rows) { turns[peer] = Object.freeze(rows); }
function liveTurn(peer) {
  const a = turns[peer];
  // A late durable page can sort after the running turn (equal clocks,
  // clock adjustment). Order belongs to the ledger, not to stream identity.
  if (a) for (let i=a.length-1;i>=0;i--) if (a[i].live) return a[i];
  return null;
}
// Ход по его СЕРВЕРНОЙ идентичности (turnId = id durable-записи). Ищем с конца:
// нужный ход почти всегда последний.
function turnById(peer, id) {
  const arr = peerTurns(peer);
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i].key === id) return arr[i];
  return null;
}

function anchorReplyTurn(m) {
  // Ход, стартовавший до записи нашего сообщения (гонка verdict/turn-start),
  // привязывается к нему: он на него и отвечает — тогда порядок «сообщение →
  // работа → ответ» держится независимо от того, что успело раньше.
  if (m.dir === 'out') {
    for (const t of peerTurns(m.peer)) {
      if (t.awaitingOwnMsg && t.awaitingOwnMsg===m.chatId) { t.afterId = m.id; t.awaitingOwnMsg = false; }
    }
  }
}

function startLiveTurn(fresh,prev) {
  const arr = peerTurns(fresh.peer).slice();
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
    return false;
  } else {
    // Действительно новый ход. Другой ход пира, зависший живым (пропущенный
    // turn-end: разрыв SSE, рестарт сервера посреди хода), — запечатать: двух
    // живых ходов у пира не бывает, его durable-истина догонит при загрузке.
    for (const t of arr) if (t.live) { t.live = false; t.incomplete = true; }
    arr.push(fresh);
  }
  adoptTurns(fresh.peer,arr);
  return true;
}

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
function mergeRestoredTurns(peer,rows,gap) {
  const live = liveTurn(peer);
  const restored = rows.map(restoreTurn);
  // Живой ход (из SSE-replay) не трогаем — он ещё не записан на диск. Ключи живого
  // и durable — ОДНО пространство id (turnId = id записи): ход, успевший кончиться
  // и записаться, приходит в restored под тем же ключом — durable-истина побеждает.
  const merged = new Map(peerTurns(peer).map(t => [t.key, t]));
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
        a.at===b.at&&a.body===b.body&&a.input===b.input&&a.fileRef===b.fileRef&&a.legacyIap===b.legacyIap;
      t.inboundOpen=!!prior.inboundOpen&&sameIap(t.inbound,prior.inbound);
      for(const [i,s] of t.steps.entries()){
        if(s.kind!=='inbound'&&!s.outbound)continue;
        const old=prior.steps?.[i];
        if(old?.open&&sameIap(s,old))s.open=true;
      }
      transferDisclosures(prior,t);
      t.pauseIap=prior.pauseIap;t.expiredIap=prior.expiredIap;
    }
    merged.set(t.key,t);
  }
  if (live && !merged.has(live.key)) merged.set(live.key, live);
  adoptTurns(peer, [...merged.values()].sort((a,b)=>a.startedAt-b.startedAt));
}
