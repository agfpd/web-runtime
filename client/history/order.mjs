import { ledgerEvents } from './events.mjs';
export { ledgerOrder };
/** Хронология → элементы ленты: подряд идущие шаги ОДНОГО хода склеиваются в блок.
 *  Сообщение (или шаг другого хода) блок закрывает. */
function ledgerOrder(msgs, turns) {
  const items = [],lastBlock=new Map();
  let block = null;
  for (const e of ledgerEvents(msgs, turns)) {
    if (e.kind === 'msg') {
      block = null;
      items.push({ kind: 'msg', ref: e.ref });
      continue;
    }
    if (!block || block.turn !== e.turn) {
      // Arrival order and native event time may differ. Index zero
      // need not lead its block (mixed legacy and timestamped rows).
      const previous=lastBlock.get(e.turn);
      if(previous)previous.endsTurn=false;
      block = { kind: 'turn', turn: e.turn, ref: e.turn.key + '#' + e.idx, steps: [], first: e.idx,
        startsTurn:!previous,endsTurn:true };
      lastBlock.set(e.turn,block);
      items.push(block);
    }
    if (e.step) block.steps.push({ step: e.step, idx: e.idx });
  }
  return items;
}
