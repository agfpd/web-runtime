// ── notices: пир онемел из-за ошибки API (доки 19) ────────────────────────────
//
// Notice — НЕ аппрув: односторонний, никто не ждёт, резолвить нечего (§1). Здесь
// только рендер — ни одной кнопки решения. Обязанность §4.2: НЕТ resetsAtMs ⇒
// честно «время сброса неизвестно»; подставлять 5h/7d из статуслайна ЗАПРЕЩЕНО —
// это другой лимит (при мёртвом fable ядро намерило 5h 11%, wk 66%).
//
// Доска СВЁРНУТА по умолчанию и имеет потолок: шесть карточек на iPhone владельца
// съели весь экран — чат и панель стали недоступны. Информация о немоте ценна,
// стена уведомлений на рабочем месте — нет.

const NTC_DISMISS_KEY = 'console-notices-dismissed';

/** Ключ карточки по ДОКУМЕНТИРОВАННЫМ полям, не по id: id не переживает рестарт
 *  демона (§4.5), а «скрыл» должен переживать. */
function isNotifierNotice(n) {
  return n.kind === 'notifier-undelivered' || n.kind === 'delivery-audit-gap' || n.kind === 'monitor-silent';
}
function noticeKey(n) {
  if (isNotifierNotice(n)) return n.kind + ':' + n.id;
  return [n.personality, n.runtime, n.kind, n.errorType, n.model].join('|');
}

function loadDismissed() {
  try { return JSON.parse(localStorage.getItem(NTC_DISMISS_KEY) || '{}'); } catch { return {}; }
}
function saveDismissed(d) {
  try { localStorage.setItem(NTC_DISMISS_KEY, JSON.stringify(d)); } catch {}
}

/** Скрыто ли — и НЕ случилось ли с тех пор снова. Скрываем не пира навсегда, а
 *  конкретное состояние: новая немота (вырос count или lastMs) всплывает опять,
 *  иначе «скрыл» превратился бы в глушилку сигнала. */
function isDismissed(n) {
  const d = state.ntcDismissed[noticeKey(n)];
  if (!d) return false;
  if (isNotifierNotice(n)) return n.revision <= d.revision;
  if ((n.count || 1) > (d.count || 1)) return false;
  if ((n.lastMs || n.createdMs || 0) > (d.lastMs || 0)) return false;
  return true;
}

function dismissNotice(n) {
  state.ntcDismissed[noticeKey(n)] = isNotifierNotice(n) ? { revision: n.revision } : { count: n.count || 1, lastMs: n.lastMs || n.createdMs || Date.now() };
  if(full)saveDismissed(state.ntcDismissed);
  else if(noticeHashes.has(n)){
    try { sessionStorage.setItem(noticeHashes.get(n),'1'); } catch {}
  }
  renderNotices();
}

const deliveryHighWater = new Map();
let noticeRequest = 0, noticeApplied = 0;

// Scope the local seen marker to one family + exact revision. Neither
// daemon IDs, session family nor notice strings go into browser storage.
const noticeHashes=new WeakMap();
let noticeEpoch=0;
async function loadNotices() {
  if(!feature('notices') || (!full && (gateLocked()||pausedTab()||!receiptScope)))return;
  const epoch=noticeEpoch, scope=receiptScope;
  const seq = ++noticeRequest;
  let result;
  try { result = await fetchJson('/api/notices', { cache: 'no-store' }); }
  catch { return; }
  const valid = result.status === 200 && Array.isArray(result.body?.notices);
  const rows = valid ? result.body.notices : [];
  if(!full){
    if(!valid)return;
    const marked=[];
    await Promise.all(rows.map(async n=>{
      const key=noticeKey(n);
      const d=isNotifierNotice(n)?{revision:n.revision}:{count:n.count||1,lastMs:n.lastMs||n.createdMs||0};
      try {
        const hash='notice.v1.'+await digestHex(JSON.stringify([scope,key,d]));
        noticeHashes.set(n,hash);
        if(sessionStorage.getItem(hash)==='1')marked.push([key,d]);
      } catch {}
    }));
    if(epoch!==noticeEpoch||gateLocked()||scope!==receiptScope||pausedTab()||seq<=noticeApplied)return;
    for(const [key,d] of marked)state.ntcDismissed[key]=d;
  }
  // Only the newest successful snapshot controls membership. A slow older
  // request may still carry a higher revision of an existing incident.
  const latest = valid && seq > noticeApplied;
  if (latest) noticeApplied = seq;
  const previous = state.notices || [];
  const members = latest ? rows : previous;
  for (const n of rows) {
    if (!isNotifierNotice(n)) continue;
    const old = deliveryHighWater.get(n.id);
    if (!old || n.revision > old.revision) deliveryHighWater.set(n.id, n);
  }
  const list = [];
  const included = new Set();
  for (const n of members) {
    if (!isNotifierNotice(n)) {
      if (valid) list.push(n);
    } else if (!included.has(n.id)) {
      included.add(n.id);
      list.push(deliveryHighWater.get(n.id));
    }
  }
  // Заметность новой немоты: пульс на свёрнутой шапке, если появился ключ,
  // которого мы ещё не видели.
  const known = state.ntcSeen;
  let fresh = false;
  for (const n of list) {
    const k = noticeKey(n);
    if (!known[k] && !isDismissed(n)) fresh = true;
    known[k] = true;
  }
  state.notices = list;
  renderNotices(fresh);
}

function notifierTitle(n) {
  if (n.kind === 'monitor-silent') return n.recovered ? 'iapeer-monitor · restored' : 'iapeer-monitor · log alert';
  if (n.kind === 'delivery-audit-gap') return 'Delivery audit gap';
  if (n.recovered) return 'Notifier delivery recovered';
  if (n.counts.waiting) return 'Notifier delivery delayed';
  if (n.counts.unknown) return 'Notifier delivery unconfirmed';
  return 'Notifier delivery incomplete';
}

function renderNotices(fresh) {
  const box = $('notices');
  const visible = (state.notices || []).filter(n => !isDismissed(n));
  document.body.classList.toggle('has-notices', visible.length > 0);
  if (!visible.length) { box.classList.remove('open', 'fresh'); return; }

  const plural = visible.length === 1 ? 'peer went silent'
    : 'peers went silent';
  const incidents = visible.filter(isNotifierNotice);
  box.classList.toggle('recovered', visible.every(n => isNotifierNotice(n) && n.recovered));
  let title;
  if (!incidents.length) {
    title = visible.length === 1
      ? `${visible[0].personality || 'peer'} went silent — ${visible[0].errorType || 'API error'}`
      : `${visible.length} ${plural}`;
  } else if (visible.length === 1) {
    title = notifierTitle(incidents[0]);
  } else {
    const monitors = incidents.filter(n => n.kind === 'monitor-silent');
    const label = monitors.length ? 'iapeer-monitor'
      : incidents.some(n => n.kind === 'delivery-audit-gap') ? 'delivery audit gap'
      : incidents.length + ' delivery incident' + (incidents.length === 1 ? '' : 's');
    title = visible.length + ' notices · ' + label;
  }
  box.querySelector('.ntc-title').textContent = title;
  if (fresh) {
    box.classList.add('fresh');
    setTimeout(() => box.classList.remove('fresh'), 3500);
  }

  $('ntc-list').innerHTML = visible.map(n => {
    if (isNotifierNotice(n)) {
      const c = n.counts;
      return '<div class="ntc delivery' + (n.recovered ? ' recovered' : '') + '" data-key="' + esc(noticeKey(n)) + '" data-revision="' + n.revision + '">' +
        '<div class="ntc-row"><span class="ntc-sum">' + notifierTitle(n) + '</span>' +
        '<button class="ntc-x" data-dismiss="' + esc(n.id) + '" title="dismiss — not a fix, just ‘seen’">✕</button></div>' +
        (n.kind === 'monitor-silent' ? '<div class="delivery-id">' +
          (n.recovered ? 'The iapeer-monitor log is updating again' : 'The iapeer-monitor log has not updated for over 10 minutes or is unavailable') + '</div>' :
        n.kind === 'delivery-audit-gap' ? '<div class="delivery-id">Delivery records are incomplete.</div>' :
        '<div class="delivery-counts"><span>Waiting: ' + c.waiting + '</span><span>Unknown: ' + c.unknown +
        '</span><span>Expired: ' + c.expired + '</span><span>Accepted: ' + c.accepted + '</span></div>') +
        (Number.isSafeInteger(n.unclassified) ? '<div class="delivery-id">Of these, cause unknown: ' + n.unclassified + '</div>' : '') +
        '<div class="delivery-id mono">' + esc(n.id) + '</div></div>';
    }
    const times = (n.count || 1) > 1 ? '<span class="ntc-count">×' + n.count + '</span>' : '';
    // Обязанность §4.2 — здесь и живёт честность про время сброса.
    const reset = typeof n.resetsAtMs === 'number'
      ? 'resets at ' + esc(fmtTs(new Date(n.resetsAtMs).toISOString()))
      : 'reset time unknown';
    // summary ядра уже несёт «пир · рантайм — ошибка (модель)» — не дублируем.
    const sum = n.summary || [n.personality, n.runtime].filter(Boolean).join(' · ') + ' — ' + (n.errorType || 'API error');
    return '<div class="ntc' + (state.ntcOpen[n.id] ? ' open' : '') + '" data-key="' + esc(noticeKey(n)) + '">' +
      '<div class="ntc-row"><span class="ntc-sum">' + esc(sum) + '</span>' + times +
      '<button class="ntc-x" data-dismiss="' + esc(n.id) + '" title="dismiss — not a fix, just ‘seen’">✕</button></div>' +
      '<div class="ntc-reset">' + esc(reset) +
      (n.content ? ' · <button class="ntc-more" data-more="' + esc(n.id) + '">' +
        (state.ntcOpen[n.id] ? 'hide text' : 'show full') + '</button>' : '') + '</div>' +
      (n.content ? '<div class="ntc-body"><pre class="io">' + esc(n.content) + '</pre></div>' : '') +
      '</div>';
  }).join('');
}

$('ntc-head').addEventListener('click', () => $('notices').classList.toggle('open'));
$('ntc-clear').addEventListener('click', () => {
  for (const n of (state.notices || [])) if (!isDismissed(n)) dismissNotice(n);
});
$('notices').addEventListener('click', e => {
  if (!e.target.closest) return;
  const x = e.target.closest('[data-dismiss]');
  if (x) {
    const n = (state.notices || []).find(i => i.id === x.dataset.dismiss);
    if (n) dismissNotice(n);
    return;
  }
  const more = e.target.closest('[data-more]');
  if (more) {
    state.ntcOpen[more.dataset.more] = !state.ntcOpen[more.dataset.more];
    renderNotices();
  }
});
