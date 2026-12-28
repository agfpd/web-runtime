function renderChatHeader() {
  const pill = $('peerPill');
  if (!state.selected) {
    $('chatPeer').replaceChildren('—');
    $('peerAvatar').textContent = '';
    pill.style.visibility = 'hidden';
    $('warnList').classList.remove('open');
    return;
  }
  pill.style.removeProperty('visibility'); // inherit the session lock
  $('chatPeer').replaceChildren(state.selected);
  if($('peerAvatar').dataset.id!==state.selected||!$('peerAvatar').textContent){
    $('peerAvatar').dataset.id=state.selected;
    $('peerAvatar').textContent=state.selected.charAt(0).toUpperCase();
    mountAvatar($('peerAvatar'),state.selected);
  }
  const p = state.peers.find(x => x.personality === state.selected);
  $('chatPeer').dataset.engine=p?.last_active_runtime||p?.default_runtime||'';
  const portrait=Array.from($('peers').children).find(el=>el.dataset.peer===state.selected)?.firstElementChild;
  $('peerAvatar').style.setProperty('--h',portrait?.style.getPropertyValue('--h')||'216');
  pill.title = p && p.description ? p.description : state.selected; // описание — в подсказку, не в полосу
  $('chatPeer').title=[state.selected,p?.description].filter(Boolean).join(' — ');
  const warns = peerWarnings(p);
  const pw = $('peerWarn'), wl = $('warnList');
  pw.classList.toggle('on', warns.length > 0);
  pw.textContent = warns.length ? '⚠ ' + warns.length : '';
  pw.title = warns.join('\n');
  wl.innerHTML = warns.map(w => '<div>⚠ ' + esc(w) + '</div>').join('');
  if (!warns.length || wl.dataset.peer !== state.selected) wl.classList.remove('open'); // список — свой у каждого пира
  wl.dataset.peer = state.selected;
}
