export { peerWork, peerActivityKey, peerCompare };
// Порядок панели (заказ владельца 17.07): «список пиров сортируется по последней
// активности по умолчанию от недавних к поздним». Ключ — то, что строка панели
// ПОКАЗЫВАЕТ (проверяемо механически: DOM-порядок против видимых данных):
//  • занят сейчас (activitySummary.busy — у строки «▸ …») — активность «сейчас»,
//    выше любого недавно вставшего;
//  • иначе last_active_ms из Fleet (подпись «last active …»);
//  • совсем без активности («—») — вниз.
// Тай-брейк — имя: равные ключи стоят устойчиво, порядок не дёргается.
// Живость: renderPeers и так дёргается на каждый fleet-снапшот, summary-SSE и
// 30-секундный тик — порядок перестраивается сам, отдельного механизма не нужно.
function peerWork(p, activity) {
  const s = activity(p.personality);
  if(s?.busy!==true)return;
  // A fleet snapshot can veto an old summary, never manufacture work
  // from a recent timestamp, process, or unfiltered activity flag.
  if(s.runtime&&Array.isArray(p.runtimes)){
    const rt=p.runtimes.find(r=>r.runtime===s.runtime);
    if(!rt||rt.status!=='live'||rt.activity==='idle')return;
  }
  return s;
}
function peerActivityKey(p, activity) {
  if (peerWork(p, activity)) return Number.MAX_SAFE_INTEGER;
  return typeof p.last_active_ms === 'number' && p.last_active_ms > 0 ? p.last_active_ms : 0;
}
function peerCompare(a, b, activity) {
  return peerActivityKey(b, activity) - peerActivityKey(a, activity) ||
    (a.personality < b.personality ? -1 : a.personality > b.personality ? 1 : 0);
}
