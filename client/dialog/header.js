import { esc } from './markdown.mjs';
import { avatarHue, mountAvatar } from '../fleet/directory.js';
import { peerWarnings } from '../fleet/runtime.mjs';
import { fleetPeer } from '../fleet/snapshot.js';
import { $ } from '../ui/dom.js';
export { renderChatHeader };

function renderChatHeader(peer) {
  const pill = $('peerPill');
  if (!peer) {
    $('chatPeer').replaceChildren('—');
    $('peerAvatar').textContent = '';
    pill.style.visibility = 'hidden';
    $('warnList').classList.remove('open');
    return;
  }
  pill.style.removeProperty('visibility'); // inherit the session lock
  $('chatPeer').replaceChildren(peer);
  if($('peerAvatar').dataset.id!==peer||!$('peerAvatar').textContent){
    $('peerAvatar').dataset.id=peer;
    $('peerAvatar').textContent=peer.charAt(0).toUpperCase();
    mountAvatar($('peerAvatar'),peer);
  }
  const p = fleetPeer(peer);
  if(p?.intelligence!=='artificial')$('chatPeer').dataset.engine=p?.last_active_runtime||p?.default_runtime||'';
  $('peerAvatar').style.setProperty('--h',avatarHue(peer));
  pill.title = p && p.description ? p.description : peer; // описание — в подсказку, не в полосу
  $('chatPeer').title=[peer,p?.description].filter(Boolean).join(' — ');
  const warns = peerWarnings(p);
  const pw = $('peerWarn'), wl = $('warnList');
  pw.classList.toggle('on', warns.length > 0);
  pw.textContent = warns.length ? '⚠ ' + warns.length : '';
  pw.title = warns.join('\n');
  wl.innerHTML = warns.map(w => '<div>⚠ ' + esc(w) + '</div>').join('');
  if (!warns.length || wl.dataset.peer !== peer) wl.classList.remove('open'); // список — свой у каждого пира
  wl.dataset.peer = peer;
}
$('peerWarn').addEventListener('click', e => { e.stopPropagation(); $('warnList').classList.toggle('open'); });
