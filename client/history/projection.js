import { messagesFor } from './journal.js';
import { ledgerOrder } from './order.mjs';
import { historyCutoff, showingOlder } from './pages.js';
import { workBlocks } from '../turns/work-blocks.js';
export { blocksForTurn, ledgerMessages };

/** События ленты для пира — ЕДИНСТВЕННЫЙ источник для ВСЕХ, кто считает порядок:
 *  и полная отрисовка, и точечный патч живого хода обязаны видеть одни и те же
 *  сообщения. Функция берёт их САМА — передать «ничего» больше нельзя.
 *
 *  Здесь жил живой регресс 16.07: `patchTurn` и тикер звали ledgerOrder с ПУСТЫМ
 *  списком сообщений. Без сообщений разрыв не вычисляется по построению → живой ход
 *  слипался в один блок и новые шаги дописывались ВЫШЕ пузыря. Чинилось следующим
 *  событием: оно звало renderLog, а тот сообщения видел. Владелец описал это точнее
 *  нас: «история сверху опять» + «после отправки второго сообщения встала на место».
 *  Durable и hard-refresh при этом были зелёными — они смотрят ПОСЛЕ оседания. */
function ledgerMessages(peer) {
  const all = messagesFor(peer);
  const cutoff = showingOlder(peer) ? null : historyCutoff(peer);
  return typeof cutoff === 'number' ? all.filter(m => Date.parse(m.ts) >= cutoff) : all;
}

/** Куски ОДНОГО хода — по тем же событиям, что и вся лента. */
function blocksForTurn(t) {
  return workBlocks(ledgerOrder(ledgerMessages(t.peer), [t])).filter(i => i.kind === 'turn');
}
