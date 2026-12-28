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
function peerWork(p) {
  const s = state.activitySummary[p.personality];
  if(s?.busy!==true)return;
  // A fleet snapshot can veto an old summary, never manufacture work
  // from a recent timestamp, process, or unfiltered activity flag.
  if(s.runtime&&Array.isArray(p.runtimes)){
    const rt=p.runtimes.find(r=>r.runtime===s.runtime);
    if(!rt||rt.status!=='live'||rt.activity==='idle')return;
  }
  return s;
}
function peerActivityKey(p) {
  if (peerWork(p)) return Number.MAX_SAFE_INTEGER;
  return typeof p.last_active_ms === 'number' && p.last_active_ms > 0 ? p.last_active_ms : 0;
}
function peerCompare(a, b) {
  return peerActivityKey(b) - peerActivityKey(a) ||
    (a.personality < b.personality ? -1 : a.personality > b.personality ? 1 : 0);
}

function fmtAgo(epochMs) {
  const s = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}

// Панель = iapeer list (правки владельца): имя + пер-рантайм глифы + last-active у
// КАЖДОГО пира (из Fleet last_active_ms); описания убраны; у занятых вместо
// last-active — текущее действие.
// Системные пиры (правка владельца: не мешать с обычными) — критерий из реестра:
// intelligence === 'absent' (timer, watcher, voice-notifier — программные
// отправители без модели), они уходят в отдельную секцию.
function isSystemPeer(p) { return p.intelligence === 'absent'; }

// Человеко-пиры (сейчас это только владелец) в панели не показываются: панель —
// список тех, с кем владелец переписывается, и себя самого там быть не может
// (его строка висела с прочерком вместо статуса и занимала первую позицию).
// Критерий — intelligence из реестра, а не имя «arthur»: правило семантическое,
// имя тут случайно. Сущность НЕ трогаем — только отображение: пир остаётся в
// state.peers, как это уже сделано для системных (absent), так что «потом
// подумаем куда» его не потеряет.
function isHumanPeer(p) { return p.intelligence === 'natural'; }

// Легенда (правка владельца): вместо словесных расшифровок — монохромные ОБРАЗЦЫ
// точек в каждом состоянии; смысл несёт подсказка на каждом образце.
function renderLegend() {
  const seen = new Set();
  // Легенда объясняет точки, которые ВИДНЫ в панели: рантаймы пиров, которых там
  // нет (человеко-пиры → telegram/web), в ключе были бы подписью к пустоте.
  for (const p of state.peers) {
    if (isSystemPeer(p) || isHumanPeer(p)) continue;
    for (const r of (p.runtimes || [])) seen.add(r.runtime);
  }
  const dots = [...seen].sort().map(rt =>
    '<span class="lrow" style="gap:4px"><span class="rdot r-live" style="--rt:' + runtimeColor(rt) + '"></span>' + esc(rt) + '</span>'
  ).join('');
  // Образцы состояний — с ВИДИМЫМИ подписями (правка владельца: «не подписано, что
  // значат кружки»); подсказки не читаются без наведения. Обе строки собраны одной
  // структурой (.lrow → .lrow), поэтому стоят ровно друг под другом.
  const samples = [['r-live', 'awake'], ['r-asleep', 'asleep'], ['r-stopped', 'stopped']].map(
    ([cls, label]) =>
      '<span class="lrow" style="gap:4px"><span class="rdot mono ' + cls + '" title="' + label + '"></span>' + label + '</span>',
  ).join('');
  $('legend').innerHTML = '<div class="lrow">' + dots + '</div>' +
    '<div class="lrow lrow2">' + samples + '</div>';
}

// Системные пиры (правка владельца): из боковой панели убраны совсем — живут
// индикаторами в верхней панели рядом с chat/fleet. Доступ к их чату сохранён:
// индикатор кликабелен (мой выбор — убрать из панели, но не отрезать канал).
function renderSysInd() {
  const sys = state.peers.filter(isSystemPeer);
  $('sysInd').innerHTML = sys.map(p => {
    const rts = p.runtimes || [];
    const live = rts.some(r => r.status === 'live');
    const stopped = rts.length > 0 && rts.every(r => r.status === 'stopped');
    // Зелёный = сессия поднята («working» — только по activity, docs/15). Иначе приглушённый — но НЕ красный: пир вроде
    // voice-notifier остановлен по замыслу, тревожить этим владельца незачем;
    // точную причину несёт подсказка.
    const working = rts.some(r => r.status === 'live' && r.activity === 'working');
    const title = p.personality + ' — ' + (working ? 'working' : live ? 'awake' : stopped ? 'stopped' : 'asleep');
    return '<button class="sysind" data-peer="' + esc(p.personality) + '" title="' + esc(title) + '">' +
      '<span class="dot' + (live ? ' on' : stopped ? ' rdot r-stopped mono' : ' idle') + '"></span>' + esc(p.personality) + '</button>';
  }).join('');
  for (const b of $('sysInd').querySelectorAll('.sysind')) {
    b.addEventListener('click', () => { $('settings').close(); selectPeer(b.dataset.peer); });
  }
}

function warnMark(p) {
  const w = peerWarnings(p);
  return w.length ? '<span class="pwarn" title="' + esc(w.join('\n')) + '">⚠</span>' : '';
}

function elapsed(ms) {
  const sec=Math.max(1,Math.floor(ms/1000));
  return sec<60?sec+' с':sec<3600?Math.floor(sec/60)+' мин':Math.floor(sec/3600)+' ч';
}
function chatStamp(ms) {
  if (!ms || !Number.isFinite(ms)) return '';
  const age=Date.now()-ms;
  if(age<60000)return 'сейчас';
  if(age<86400000)return elapsed(age)+' назад';
  const d=new Date(ms), today=new Date();
  today.setHours(0,0,0,0);
  today.setDate(today.getDate()-1);
  if(ms>=today.getTime())return 'вчера';
  today.setDate(today.getDate()-5);
  return d.toLocaleDateString('ru-RU',ms>=today.getTime()?{weekday:'short'}:{day:'2-digit',month:'2-digit'});
}

// Only the server projection can populate the list. Invalidate an in-flight
// page on a live delivery; never borrow text from an unscoped replay or draft.
let previewEpoch=0,previewTimer,previewStarted=false,previewActive=false;
function clearPreviews(){
  if(localOnly())return;
  ++previewEpoch;
  clearTimeout(previewTimer);
  previewStarted=false;
  state.previews.clear();
  renderPeers();
}
function requestPreviews(){
  if(state.meta?.chatPreviews!==1||!receiptScope||gateLocked())return;
  previewStarted=true;
  ++previewEpoch;
  clearTimeout(previewTimer);
  if(!previewActive)previewTimer=setTimeout(refreshPreviews,80);
}
async function refreshPreviews(){
  const ticket=previewEpoch,scope=receiptScope,baseline=new Map(state.previews);
  previewActive=true;
  try{
    const {status,body}=await fetchJson('/api/chat-previews');
    if(ticket!==previewEpoch||receiptScope!==scope||gateLocked())return;
    for(const [peer,m] of baseline)if(state.previews.get(peer)===m)state.previews.delete(peer);
    if(status===200&&Array.isArray(body?.previews)){
      for(const m of body.previews)if(allowed(m.peer)&&m.id>(state.previews.get(m.peer)?.id||0))state.previews.set(m.peer,m);
    } else previewStarted=false;
    renderPeers();
  }finally{
    previewActive=false;
    if(ticket!==previewEpoch&&previewStarted)requestPreviews();
  }
}
function livePreview(m){
  if(m.previewSafe!==true||!allowed(m.peer)||m.kind||typeof m.text!=='string'||!Number.isSafeInteger(m.id)||m.id<=(state.previews.get(m.peer)?.id||0))return;
  state.previews.set(m.peer,{peer:m.peer,id:m.id,ts:m.ts,dir:m.dir,text:Array.from(m.text.trim().replace(/\s+/g,' ').slice(0,321)).slice(0,160).join('')});
  renderPeers();
}

function mountAvatar(container,id) {
  const img=document.createElement('img');
  img.alt='';img.loading='lazy';img.style.opacity='0';
  img.onload=()=>{img.style.opacity='1'};
  img.onerror=()=>img.remove();
  const path='/api/avatar/'+encodeURIComponent(id);
  if(localOnly())parkedImages.set(img,path);
  else if(!gateLocked())img.src=path;
  container.append(img);
}

function peerRowHtml(p,m) {
  const id=p.personality, s=peerWork(p);
  const glyphs=(p.runtimes||[]).map(glyphFor).join('');
  const unread=state.unread[id]||0;
  const initials=id.split('-').filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase();
  let hue=0;
  for(const c of id) hue=(hue*31+c.charCodeAt(0))%360;
  const active=p.last_active_ms>0 ? p.last_active_ms : 0;
  const working='<span class="working">'+'Работает'+'</span>';
  let preview='';
  if (s?.busy) {
    const start=Date.parse(s.since);
    const name=['exec_command','shell'].includes(s.tool)?'Shell':s.tool;
    preview='<span class="actionName">▸ '+(name?esc(name+(s.label?': '+s.label:'')):working)+'</span>'+
      (start?'<span class="duration">· '+elapsed(Date.now()-start)+'</span>':'');
  } else if (m) {
    const text=(m.text||'').slice(0,300).trim() || (m.files?.length||m.photos?.length||m.attachments?.length?'Вложение':'');
    preview=esc(text && (m.dir==='out'?'Вы: ':'')+text);
  }
  const runtime=s?.busy?s.runtime:p.last_active_runtime;
  const title=[p.description||id,active?'last active '+fmtAgo(active)+' '+(p.last_active_runtime||''):''].filter(Boolean).join(' · ');
  return '<div role="button" tabindex="0" class="peer'+(state.selected===id?' sel':'')+'" data-peer="'+esc(id)+'" title="'+esc(title)+'">'+
    '<span class="portrait" aria-hidden="true" style="--h:'+((hue+7)%360)+'">'+esc(initials)+'</span>'+
    '<span class="col"><span class="headline"><span class="name">'+esc(id[0].toUpperCase()+id.slice(1))+'</span>'+warnMark(p)+
    (state.pending.some(x=>x.peer===id&&['unknown','rejected'].includes(x.status))?'<span class="badge" aria-label="Check delivery">!</span>':'')+
    '<time>'+(s?.busy?'сейчас':chatStamp(active))+'</time></span>'+
    '<span class="body"><span class="lines"><span class="status">'+glyphs+
    '<span class="runtime">'+esc(runtime||'')+'</span>'+(s?.tool?working:'')+'</span>'+
    '<span class="preview '+(s?.busy?'act':'last')+'">'+preview+'</span></span>'+
    (unread?'<span class="badge">'+unread+'</span>':'')+'</span></span></div>';
}

function renderRuntimeRows() {
  if (!$('fleetDetails').open) return;
  $('runtimeRows').innerHTML=state.peers.filter(p=>!isSystemPeer(p)&&!isHumanPeer(p)).map(p=>
    '<div>'+esc(p.personality)+(p.runtimes||[]).map(glyphFor).join('')+
    '<small>'+esc([p.last_active_runtime,p.last_active_ms?fmtAgo(p.last_active_ms):''].filter(Boolean).join(' · '))+'</small></div>'
  ).join('');
}

// Touch hover may outlive navigation in WebKit. Bind feedback to a
// particular pressed node, not the row index or a visited peer.
let heldRow=null,rowPress=null;
function releaseRow(){
  if(heldRow)delete heldRow.dataset.held;
  heldRow=null;
}
// A snapshot can replace the exact descendant under the finger even when
// the peer didn't move. Keep that subtree until the browser's real click.
// Reordering/removal still replaces the entire row immediately.
function finishRow(){
  const down=rowPress;
  rowPress=null;
  releaseRow();
  if(down?.dirty&&down.row.isConnected&&!gateLocked())renderPeers();
}
function cancelRow(){
  if(rowPress)rowPress.cancel=true;
  releaseRow();
}
$('peers').addEventListener('pointerdown',e=>{
  if(!e.isPrimary)return cancelRow();
  finishRow();
  const row=e.target.closest('.peer');
  if(!row||e.button!==0)return;
  heldRow=row;row.dataset.held='';
  rowPress={row,id:e.pointerId,x:e.clientX,y:e.clientY,top:row.getBoundingClientRect().top,
    list:$('peers').scrollTop,side:$('sidebar').scrollTop};
});
function movedRow(e,down){
  return Math.hypot(e.clientX-down.x,e.clientY-down.y)>8||!down.row.isConnected||
    Math.abs(down.row.getBoundingClientRect().top-down.top)>1||
    $('peers').scrollTop!==down.list||$('sidebar').scrollTop!==down.side;
}
window.addEventListener('pointermove',e=>{
  if(rowPress?.id===e.pointerId&&!rowPress.cancel&&movedRow(e,rowPress))cancelRow();
},true);
window.addEventListener('pointerup',e=>{
  const down=rowPress;
  if(down?.id!==e.pointerId)return;
  if(movedRow(e,down))cancelRow();
  releaseRow();
  setTimeout(()=>{if(rowPress===down)finishRow()},500);
},true);
window.addEventListener('lostpointercapture',releaseRow,true);
for(const event of ['pointercancel','pagehide','gate-suspend'])
  window.addEventListener(event,finishRow,true);
// Ignore a search field's blur during the press; only window blur cancels it.
window.addEventListener('blur',finishRow);
document.addEventListener('visibilitychange',finishRow);
for(const id of ['peers','sidebar'])$(id).addEventListener('scroll',()=>{
  if(rowPress&&($('peers').scrollTop!==rowPress.list||$('sidebar').scrollTop!==rowPress.side))cancelRow();
},{passive:true});
function renderPeers() {
  const total=Object.values(state.unread).reduce((a,b)=>a+b,0);
  $('unreadTotal').textContent=total>99?'99+':total||'';
  const q = state.filter.trim().toLowerCase();
  const all = state.peers
    .filter(p => !q || p.personality.includes(q) || (p.description || '').toLowerCase().includes(q))
    .sort(peerCompare);
  // Системных в боковой панели нет вовсе — они в шапке (renderSysInd).
  // Keep the pointer target through snapshot refreshes. Never retarget a
  // mounted row to a different peer, even when the list is re-sorted.
  const list=$('peers');
  const rows=all.filter(p => !isSystemPeer(p) && !isHumanPeer(p));
  $('emptySearch').hidden=!q||!!rows.length;
  const previews=state.previews;
  while(list.children.length>rows.length)list.lastElementChild.remove();
  for (const [i,p] of rows.entries()) {
    const old=list.children[i], html=peerRowHtml(p,previews.get(p.personality));
    if(old && old.rowMarkup===html)continue;
    if(old&&old===rowPress?.row&&old.dataset.peer===p.personality){
      rowPress.dirty=true;
      continue;
    }
    const template=document.createElement('template');
    template.innerHTML=html;
    const el=template.content.firstElementChild;
    if(old && old.dataset.peer===p.personality){
      old.className=el.className;
      old.title=el.title;
      old.lastElementChild.replaceWith(el.lastElementChild);
      old.rowMarkup=html;
      continue;
    }
    mountAvatar(el.firstElementChild,p.personality);
    el.rowMarkup=html;
    if(old)old.replaceWith(el);else list.append(el);
    el.addEventListener('click', e => {
      const down=rowPress;
      const blocked=e.detail&&down&&(down.row!==el||down.cancel||movedRow(e,down));
      finishRow();
      if(blocked||!el.isConnected||navigationLocked())return;
      if(e.detail&&e.clientY>0){
        const filter=$('filterWrap').getBoundingClientRect(),legend=$('legend').getBoundingClientRect();
        if(phoneLayout.matches?(e.clientY<legend.bottom||e.clientY>filter.top):e.clientY<filter.bottom)return;
      }
      selectPeer(el.dataset.peer);
    });
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectPeer(el.dataset.peer); }
    });
  }
  scheduleWarm(state.selected?350:1200);
  renderSysInd();
  renderLegend();
  renderRuntimeRows();
}

// Относительное время в панели тикает и без fleet-событий.
setInterval(() => { if (!pausedTab()) renderPeers(); }, 30_000);

setInterval(()=>{
  if(pausedTab()||gateLocked())return;
  for(const row of $('peers').children){
    const s=state.activitySummary[row.dataset.peer];
    if(s?.busy&&s.since){
      const el=row.querySelector('.duration');
      if(el)el.textContent='· '+elapsed(Date.now()-Date.parse(s.since));
    }
  }
},1000);
function scheduleSnapshotRefetch() {
  if (fleetRefetch||snapshotJob?.again||retries.get('snapshot')?.timer||!snapshotAllowed(receiptScope)) return;
  fleetRefetch = setTimeout(() => { fleetRefetch = null; loadSnapshot(); }, 700);
}
