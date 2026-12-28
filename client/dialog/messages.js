let clockFormatter;
function fmtTs(iso) {
  try {
    const d = new Date(iso);
    clockFormatter ||= new Intl.DateTimeFormat([], {hour:'2-digit',minute:'2-digit'});
    return clockFormatter.format(d);
  } catch { return ''; }
}

// ── message rendering ────────────────────────────────────────────────────────
function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function documentAttachment(f) {
  const ext=extOf(f.name);
  return !IMAGE_EXT.has(ext)&&!VIDEO_EXT.has(ext)&&!AUDIO_EXT.has(ext);
}

function renderAttachment(m, idx, images, preview=false, fallback=false) {
  const path = (m.attachments || [])[idx];
  const name = (m.attachmentNames || [])[idx] || String(path).split('/').pop() || 'file';
  const src = '/api/file/' + m.id + '/' + idx;
  const dl = src + '?download=1';
  const start = '<span class="att"'+(fallback?' hidden':'')+' data-index="'+idx+'">';
  // Keep WebKit in this document: an ordinary link can stall live SSE.
  const download = preview?'<a class="dl">⬇</a></span></span>':'<a class="dl" download href="'+dl+'" title="download">⬇</a></span></span>';
  const ext = extOf(name) || extOf(String(path));
  if (!preview&&!fallback&&m.dir!=='in'&&IMAGE_EXT.has(ext)) {
    images.push({src,name,idx});
    return '';
  }
  if (AUDIO_EXT.has(ext)) {
    return start+'<audio controls preload="none"'+(preview?' inert':' src="'+src+'"')+'></audio>' +
      '<span class="att-card"><span class="fname">' + esc(name) + '</span>' + download;
  }
  if (VIDEO_EXT.has(ext)) {
    return start+'<video controls playsinline preload="none"'+(preview?' inert':' src="'+src+'"')+'></video>' +
      '<span class="att-card"><span class="fname">' + esc(name) + '</span>' + download;
  }
  return start+'<span class="att-card">' + ICON_FILE + '<span class="fname">' + esc(name) + '</span>' +
    download;
}

// Pending media have no server handles. Share layout, not authority.
const photoSizes=new WeakMap();
function pendingMedia(p,images){
  let cards='';
  for(const [idx,f] of (p.originalFiles||[]).entries()){
    const size=photoSizes.get(f);
    const video=size?.video||jobs.get(f)?.video;
    if(size||video){
      images.push({idx,name:(video?'Video ':'Photo ')+(idx+1),local:true,video,size});continue;
    }
    const name=f.name;
    if(full&&(IMAGE_EXT.has(extOf(name))||AUDIO_EXT.has(extOf(name))))
      cards+=renderAttachment({attachments:[name],attachmentNames:[name],dir:'out'},0,images,true);
    else cards+=fileCard(name,null,f.size);
  }
  return cards;
}
function renderMessage(m, fresh, attempt, recipient=state.selected) {
  if (m.kind === 'system') {
    return '<div class="sysnote" data-row="' + m.id + '" data-execution="' + esc(m.execution||'unknown') + '">' + esc(m.text) + ' · ' + esc(fmtTs(m.ts)) + '</div>';
  }
  const metaBits = [];
  if (m.topic) metaBits.push('<span class="mtopic">#' + esc(m.topic) + '</span>');
  const confirmed=attempt?attempt.status==='delivered':m.dir==='out' && m.peer===recipient && m.chatId && Number.isSafeInteger(m.id);
  const unavailable=m.dir==='in'&&Array.isArray(m.unavailableFiles)
    ?m.unavailableFiles.filter(name=>typeof name==='string'&&name.trim()):[];
  const media=attempt?.files||m.files?.length||m.photos?.length||m.attachments?.length||unavailable.length;
  const compact=!media&&!m.topic;
  const files=grantedFiles(m);
  const prose=m.dir==='in'&&(!media||unavailable.length||files.some(documentAttachment));
  const source=m.dir==='in'&&m.runtime&&m.runtime!=='web';
  const speak=feature('tts') && m.dir==='in' && !!m.text?.trim();
  const d=new Date(m.ts);
  const time=Number.isFinite(d.getTime())?String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0'):'';
  const checks=confirmed?'<svg class="confirmed" role="img" aria-label="Confirmed by server, not a read receipt" viewBox="0 0 15 10" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><title>Confirmed by server, not a read receipt</title><path d="M1 5l3 3 6-7M7 7l1 1 6-7"/></svg>':attempt?'<svg class="sending-check" role="img" aria-label="Sending, not confirmed" viewBox="0 0 15 10" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M1 5l3 3 6-7"/></svg>':'';
  const via=source?'<span class="sourceText"> · через '+esc(m.runtime)+'</span>':'';
  const marker=!attempt&&m.dir==='out'&&m.mode==='iap'?IAP_STAMP:'';
  metaBits.push(marker+(source&&compact?'<button type="button" class="sourceToggle" aria-expanded="false" title="Message source">'+time+via+'</button>':time+via)+checks);
  if (speak) metaBits[metaBits.length-1]+='<span class="speechDivider"> · </span><button class="spk" data-mid="' + m.id + '" title="Read aloud · first 2,000 characters" aria-label="Read aloud · first 2,000 characters">' + ICON_SPEAK + '</button>';

  const images=full?[]:photos(m);
  const atts=attempt?pendingMedia(attempt,images):boundFiles(m,files,images)+unavailable.map(name=>unavailableFile(name,m.outputPending)).join('');
  const stamp=images.length&&(!atts||images.length===files.length)&&!m.topic&&m.dir==='out'?(m.text?.trim()?' caption-time':' photo-time'):'';
  const incoming=files.length&&m.peer===recipient;
  return '<div class="msg ' + esc(m.dir) + (prose?' prose':'') + (incoming?' incoming-files':'') + (images.length?' with-album'+stamp:'') + (compact?' compact-time':'') + (confirmed||attempt?' has-checks':'') + (speak?' has-speech':'') + (fresh ? ' fresh' : '') +
    (attempt?' pending optimistic '+attempt.status+'" data-chat-id="'+esc(attempt.chatId)+'">':'" data-row="'+m.id+'">') +
    album(images,photoSizes.get(attempt||m))+'<div class="mtext md">'+
    (m.dir==='out'?(m.text?'<p>'+mdLiteral(m.text)+'</p>':''):renderMarkdown(m.text))+'</div>' + atts +
    '<span class="mmeta">' + metaBits.join(' · ') + '</span>'+(attempt?uploadControl(attempt):'')+'</div>';
}
