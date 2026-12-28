// Автодогрузка старших страниц при скролле к верху — только когда владелец УЖЕ
// раскрыл раннее; иначе сессионная граница держится (не подтягиваем молча).
$('log').addEventListener('scroll', () => {
  if (gateLocked() || !state.selected || state.loadingOlder[state.selected] || !hasOlderHistory(state.selected) || state.historyError[state.selected]) return;
  if (!state.showAll[state.selected]) return;
  if ($('log').scrollTop < 80) {
    loadOlder();
  }
});
