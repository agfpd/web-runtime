import { pausedTab } from '../connection/gate.js';
import { full } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { esc } from '../dialog/markdown.mjs';
import { fmtDur } from '../turns/metrics.js';
import { $ } from '../ui/dom.js';
export { loadApprovals };

// ── approvals: консоль подтверждает действия пиров наравне с telegram ──────────
//
// Очередь и решения живут в БРОКЕРЕ ядра — он единственный источник истины, и он
// же снимает гонку поверхностей: решение с любой (TG-кнопки, tray, CLI, консоль)
// разрешает запрос везде. Поэтому здесь никакой своей «блокировки двойного
// ответа» нет и быть не должно: второй ответ придёт на уже решённый id, демон
// откажет, а мы честно скажем «решено на другой поверхности» и перечитаем очередь.
// Fail-safe тоже ядра: любой сбой = deny, таймаут брокера 300с = default-deny —
// поэтому показываем обратный отсчёт, чтобы владелец видел, сколько осталось.
let approvals=[];
const apvOpen=Object.create(null), apvReason=Object.create(null), apvNote=Object.create(null);

async function loadApprovals() {
  if(!full)return;
  const { status, body } = await fetchJson('/api/approvals');
  if (status !== 200 || !body || !Array.isArray(body.approvals)) {
    // Демон недоступен — очередь не выдумываем, просто ничего не показываем.
    approvals = [];
  } else {
    if (JSON.stringify(approvals) === JSON.stringify(body.approvals)) return;
    approvals = body.approvals;
  }
  renderApprovals();
}

function apvLeftMs(a) {
  const exp = a.expiresMs || a.expires || 0;
  return exp ? exp - Date.now() : 0;
}

function renderApprovals() {
  const box = $('approvals');
  document.body.classList.toggle('has-approvals', approvals.length > 0);
  if (!approvals.length) { box.innerHTML = ''; return; }
  box.innerHTML = approvals.map(a => {
    const left = apvLeftMs(a);
    const leftTxt = left > 0 ? fmtDur(left) + ' until auto-deny' : 'expiring';
    const content = a.content || '';
    const note = apvNote[a.id];
    return '<div class="apv' + (apvOpen[a.id] ? ' open' : '') + '" data-id="' + esc(a.id) + '">' +
      '<div class="apv-head"><span class="apv-peer">' + esc(a.personality || '?') + '</span>' +
      '<span class="apv-kind">' + esc(a.kind || 'tool') + '</span>' +
      (a.tool ? '<span class="apv-tool">' + esc(a.tool) + '</span>' : '') +
      '<span class="apv-left' + (left > 0 && left < 60000 ? ' soon' : '') + '">' + esc(leftTxt) + '</span></div>' +
      '<div class="apv-sum">' + esc(a.summary || '') + '</div>' +
      (content ? '<button class="apv-more" data-more="' + esc(a.id) + '">' +
        (apvOpen[a.id] ? 'hide action' : 'show full action') + '</button>' +
        '<div class="apv-body"><pre class="io">' + esc(content) + '</pre></div>' : '') +
      (note ? '<div class="apv-note">' + esc(note) + '</div>' : '') +
      '<div class="apv-acts">' +
      '<button class="apv-btn apv-allow" data-decide="approve" data-id="' + esc(a.id) + '">allow</button>' +
      '<button class="apv-btn apv-deny" data-decide="deny" data-id="' + esc(a.id) + '">deny</button>' +
      '<input class="apv-reason" data-reason="' + esc(a.id) + '" placeholder="deny reason (sent to the agent)" ' +
      'value="' + esc(apvReason[a.id] || '') + '">' +
      '</div></div>';
  }).join('');
}

async function decideApproval(id, decision) {
  const btns = $('approvals').querySelectorAll('[data-id="' + CSS.escape(id) + '"]');
  for (const b of btns) if (b.tagName === 'BUTTON') b.disabled = true;
  const reason = apvReason[id] || '';
  const peer = approvals.find(a => a.id === id)?.personality;
  const { status, body } = await fetchJson('/api/approvals/' + encodeURIComponent(id) + '/' + decision, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(peer ? { 'X-Iapeer-Peer': peer } : {}) },
    body: JSON.stringify(decision === 'deny' && reason ? { reason } : {}),
  }).catch(() => ({ status: 0, body: { error: 'connection interrupted' } }));
  if (status === 200 && body.ok) {
    // Решено — брокер разошлёт approval-resolved, очередь перечитается сама;
    // но убираем сразу, чтобы не ждать события.
    approvals = approvals.filter(a => a.id !== id);
    delete apvReason[id];
    delete apvOpen[id];
    renderApprovals();
    return;
  }
  // Честно: скорее всего решено на другой поверхности (TG/tray/CLI) или истекло.
  apvNote[id] = 'not applied: ' + (body.error || ('HTTP ' + status)) +
    ' — the decision may already have been made on another surface; refreshing the queue';
  renderApprovals();
  setTimeout(() => { delete apvNote[id]; loadApprovals(); }, 2500);
}

// Отсчёт до авто-отказа тикает сам (брокер default-deny через 300с).
setInterval(() => {
  if (!approvals.length || pausedTab()) return;
  for (const el of $('approvals').querySelectorAll('.apv-left')) {
    const item = approvals.find(a => a.id === el.closest('.apv').dataset.id);
    if (!item) continue;
    const left = apvLeftMs(item);
    el.textContent = left > 0 ? fmtDur(left) + ' until auto-deny' : 'expiring';
    el.classList.toggle('soon', left > 0 && left < 60000);
  }
}, 1000);

$('approvals').addEventListener('click', e => {
  const more = e.target.closest && e.target.closest('[data-more]');
  if (more) {
    const id = more.dataset.more;
    apvOpen[id] = !apvOpen[id];
    renderApprovals();
    return;
  }
  const btn = e.target.closest && e.target.closest('[data-decide]');
  if (btn) decideApproval(btn.dataset.id, btn.dataset.decide);
});
$('approvals').addEventListener('input', e => {
  const inp = e.target.closest && e.target.closest('[data-reason]');
  if (inp) apvReason[inp.dataset.reason] = inp.value;
});
