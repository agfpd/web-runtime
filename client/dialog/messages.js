import { album, photos } from '../attachments/album.js';
import { boundFiles, grantedFiles, pendingMedia, unavailableFile } from '../attachments/cards.js';
import { photoSizeOf } from '../attachments/staging.js';
import { replyParts } from '../composer/quote.mjs';
import { feature, full } from '../connection/profile.js';
import { IAP_STAMP, esc, mdLiteral, renderMarkdown } from './markdown.mjs';
import { uploadControl } from '../receipts/pending.js';
import { ICON_SPEAK } from '../ui/icons.js';
export { fmtTs, renderMessage };

let clockFormatter;
function fmtTs(iso) {
  try {
    const d = new Date(iso);
    clockFormatter ||= new Intl.DateTimeFormat([], {hour:'2-digit',minute:'2-digit'});
    return clockFormatter.format(d);
  } catch { return ''; }
}

// ── message rendering ────────────────────────────────────────────────────────
function sentText(message){
  if(!message)return '';
  const reply=replyParts(message);
  // Preserve the exact literal, including labels, for native copying.
  if(!reply)return '<p>'+mdLiteral(message)+'</p>';
  const end=message.length-reply.text.length;
  return '<p><span class="quoted">'+esc(message.slice(0,end))+'</span>'+mdLiteral(reply.text)+'</p>';
}
function renderMessage(m, fresh, attempt, recipient) {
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
  // The speaker owns the reading lane. Resolving a preview, falling back
  // to a file or adding a document must never change its caption width.
  const prose=m.dir==='in';
  const source=prose&&m.runtime&&m.runtime!=='web';
  const speak=feature('tts') && prose && !!m.text?.trim();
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
    album(images,photoSizeOf(attempt||m))+'<div class="mtext md">'+
    (m.dir==='out'?sentText(m.text):renderMarkdown(m.text))+'</div>' + atts +
    '<span class="mmeta">' + metaBits.join(' · ') + '</span>'+(attempt?uploadControl(attempt):'')+'</div>';
}
