// ── activity: ходы работы в ЛЕНТЕ (правки владельца п.4/п.5) ───────────────────
// Корень прежних «дёрганий» и потери истории: блоки ходов жили ТОЛЬКО в DOM, а
// renderLog перерисовывает #log из state.messages — каждая перерисовка стирала их,
// и живой блок пересобирался повторным SSE-replay (мигание). Теперь ход — часть
// СОСТОЯНИЯ: завершённые остаются в ленте на своих местах, живой патчится точечно.
const act = { es: null, esPeer: null, lastEventAt: 0 };
let turnSeq = 0;

function turnsFor(peer) { return state.turns[peer] || (state.turns[peer] = []); }
function liveTurn(peer) {
  const a = state.turns[peer];
  // A late durable page can sort after the running turn (equal clocks,
  // clock adjustment). Order belongs to the ledger, not to stream identity.
  if (a) for (let i=a.length-1;i>=0;i--) if (a[i].live) return a[i];
  return null;
}
function maxMsgIdFor(peer) {
  let max = 0;
  for (const m of state.messages) if (m.peer === peer && m.id > max) max = m.id;
  return max;
}
