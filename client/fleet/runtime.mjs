import { esc } from '../dialog/markdown.mjs';
export { runtimeColor, runtimeInk, runtimeStateWord, runtimeWarnings, peerWarnings, glyphFor };
// Статус-точки (правка владельца: «кружки ничем не описаны»): ЦВЕТ = рантайм
// (claude оранжевый, codex синий — направление Артура; opencode коричневый), ЗАЛИВКА = статус
// (заполнен — работает, контур — спит, тусклый — остановлен). Не только цвет:
// форма и tooltip несут то же значение (HIG: не полагаться на цвет одиночно).
// Bright dots are not text colours. Use matching inks with contrast even
// on the tinted selected row; a missing execution source stays neutral.
const neutralRuntime = {dot:'rgb(142,142,147)',ink:'light-dark(#4b4b52,#c6c6cc)'};
const runtimePalette = {
  claude:    {dot:'rgb(255,149,0)',  ink:'light-dark(#8a3c00,#ffac48)'},
  codex:     {dot:'rgb(0,136,255)',  ink:'light-dark(#004f9e,#60b5ff)'},
  opencode:  {dot:'rgb(172,142,104)',ink:'light-dark(#5b4631,#d6b58d)'},
  telegram:  {dot:'rgb(90,200,250)', ink:'light-dark(#00566c,#76d7ff)'},
  web:       {dot:'rgb(191,90,242)', ink:'light-dark(#6e2e94,#d6a1fa)'},
  voicetalk: {dot:'rgb(48,209,88)',  ink:'light-dark(#005923,#65e387)'},
  notifier:  neutralRuntime,
};
function runtimePaint(rt) {
  return typeof rt==='string'&&Object.hasOwn(runtimePalette,rt)?runtimePalette[rt]:neutralRuntime;
}
function runtimeColor(rt) { return runtimePaint(rt).dot; }
function runtimeInk(rt) { return runtimePaint(rt).ink; }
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
function glyphFor(rt,description) {
  const color = runtimeColor(rt.runtime);
  const cls = 'rdot ' + (rt.status === 'live' ? 'r-live' : rt.status === 'stopped' ? 'r-stopped' : 'r-asleep');
  const warns = runtimeWarnings(rt);
  const title = description ? esc(description) : esc(rt.runtime) + ' — ' + runtimeStateWord(rt) +
    (typeof rt.model === 'string' && rt.model ? ' · ' + esc(rt.model) : '') +
    (warns.length ? esc('\n⚠ ' + warns.join('\n⚠ ')) : '');
  return '<span class="' + cls + '" style="--rt:' + color + '" title="' + title + '"></span>';
}
