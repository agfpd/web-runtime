import { gateLocked } from '../connection/gate.js';
import { canAutoLoadOlder, loadOlder } from './pages.js';
import { selectedPeer } from '../navigation/select.js';
import { $ } from '../ui/dom.js';

// Автодогрузка старших страниц при скролле к верху — только когда владелец УЖЕ
// раскрыл раннее; иначе сессионная граница держится (не подтягиваем молча).
$('log').addEventListener('scroll', () => {
  if (gateLocked() || !selectedPeer || !canAutoLoadOlder(selectedPeer)) return;
  if ($('log').scrollTop < 80) {
    loadOlder();
  }
});
