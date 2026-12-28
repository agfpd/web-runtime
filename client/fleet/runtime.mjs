import { esc } from '../dialog/markdown.mjs';
export { runtimeColor, runtimeStateWord, runtimeWarnings, peerWarnings, glyphFor };
// Статус-точки (правка владельца: «кружки ничем не описаны»): ЦВЕТ = рантайм
// (claude оранжевый, codex синий — направление Артура; opencode коричневый), ЗАЛИВКА = статус
// (заполнен — работает, контур — спит, тусклый — остановлен). Не только цвет:
// форма и tooltip несут то же значение (HIG: не полагаться на цвет одиночно).
const RUNTIME_COLOR = {
  claude: 'rgb(255,149,0)', codex: 'rgb(0,136,255)', telegram: 'rgb(90,200,250)',
  web: 'rgb(191,90,242)', notifier: 'rgb(142,142,147)', voicetalk: 'rgb(48,209,88)',
  opencode: 'rgb(172,142,104)',
};
function runtimeColor(rt) { return RUNTIME_COLOR[rt] || 'rgb(142,142,147)'; }
// «live» = сессия ПОДНЯТА, а не «в ходе» (Fleet API docs/15: статус и активность
// не сливаются). «working» — только по runtimes[].activity === 'working'; idle —
// «awake · idle»; unknown — так и говорим; ОТСУТСТВИЕ activity — «нет заявления»,
// а не idle и не working (обязательство клиента в доке 15). Приёмка Бориса 17.10:
// простаивающий пир не подписан «working», занятый — подписан.
const STATUS_WORD = { live: 'awake', booting: 'asleep', asleep: 'asleep', stopped: 'stopped' };
const ACTIVITY_WORD = { working: 'working', idle: 'awake · idle', unknown: 'awake · activity unknown' };
function runtimeStateWord(rt) {
  if (rt.status === 'live' && typeof rt.activity === 'string') return ACTIVITY_WORD[rt.activity] || 'awake · ' + esc(rt.activity);
  return STATUS_WORD[rt.status] || esc(rt.status);
}
// Модель последнего хода и находки self-check сессии (docs/15, ядро 0.4.122:
// runtimes[].model, runtimes[].warnings — аддитивно; нет поля — нечего сказать).
// Владелец должен видеть, что пир молча работает на неявном провайдере или без MCP.
function runtimeWarnings(rt) {
  return Array.isArray(rt.warnings) ? rt.warnings.filter(w => typeof w === 'string' && w) : [];
}
function peerWarnings(p) {
  const out = [];
  for (const rt of (p && p.runtimes) || []) for (const w of runtimeWarnings(rt)) out.push(rt.runtime + ': ' + w);
  return out;
}
function glyphFor(rt) {
  const color = runtimeColor(rt.runtime);
  const cls = 'rdot ' + (rt.status === 'live' ? 'r-live' : rt.status === 'stopped' ? 'r-stopped' : 'r-asleep');
  const warns = runtimeWarnings(rt);
  const title = esc(rt.runtime) + ' — ' + runtimeStateWord(rt) +
    (typeof rt.model === 'string' && rt.model ? ' · ' + esc(rt.model) : '') +
    (warns.length ? esc('\n⚠ ' + warns.join('\n⚠ ')) : '');
  return '<span class="' + cls + '" style="--rt:' + color + '" title="' + title + '"></span>';
}
