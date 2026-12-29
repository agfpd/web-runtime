export { isNotifierNotice, noticeKey, isDismissed };
/** Ключ карточки по ДОКУМЕНТИРОВАННЫМ полям, не по id: id не переживает рестарт
 *  демона (§4.5), а «скрыл» должен переживать. */
function isNotifierNotice(n) {
  return n.kind === 'notifier-undelivered' || n.kind === 'delivery-audit-gap' || n.kind === 'monitor-silent';
}
function noticeKey(n) {
  if (isNotifierNotice(n)) return n.kind + ':' + n.id;
  return [n.personality, n.runtime, n.kind, n.errorType, n.model].join('|');
}

/** Скрыто ли — и НЕ случилось ли с тех пор снова. Скрываем не пира навсегда, а
 *  конкретное состояние: новая немота (вырос count или lastMs) всплывает опять,
 *  иначе «скрыл» превратился бы в глушилку сигнала. */
function isDismissed(n, dismissed) {
  const d = dismissed[noticeKey(n)];
  if (!d) return false;
  if (isNotifierNotice(n)) return n.revision <= d.revision;
  if ((n.count || 1) > (d.count || 1)) return false;
  if ((n.lastMs || n.createdMs || 0) > (d.lastMs || 0)) return false;
  return true;
}
