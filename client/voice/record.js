import { hideMenu, invalidText } from '../composer/commands.js';
import { draftFiles, draftQuote, recoverDraft, rememberComposer, replaceQuote, showSendError } from '../composer/drafts.js';
import { composeReply } from '../composer/quote.mjs';
import { hasConfirmation, updateSendState } from '../composer/send.js';
import { generation, selected } from '../composer/visit.js';
import { gateLocked } from '../connection/gate.js';
import { full, ownerHeaders } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { selectedPeer } from '../navigation/select.js';
import { beginAttempt } from '../receipts/reconcile.js';
import { submitAttempt } from '../receipts/submit.js';
import { showOwnAttempt } from '../receipts/tail.js';
import { receiptScope } from '../receipts/vault.js';
import { $ } from '../ui/dom.js';
import { recorderMatches, recordingFormats } from './formats.mjs';
export { cancelRecording, interruptRecording, isRecording, loadVoiceHealth, noteSendTap };

async function loadVoiceHealth() {
  try {
    const { status, body } = await fetchJson('/api/voice/health');
    if (status !== 200 || !body.voice) document.body.classList.add('novoice');
  } catch { document.body.classList.add('novoice'); }
}

let recording=null;
function isRecording(){return !!recording}
function voiceHint(text){
  document.querySelector('#recBar .rec-hint').textContent=text;
}
function activeVoice(r){
  return recording===r && !gateLocked() && !document.hidden && selected(r.peer,r.epoch) &&
    r.family===receiptScope && (full||!window.gateVerifiedFamily||r.family===window.gateVerifiedFamily) &&
    !draftFiles.length && draftQuote===r.quote && $('input').value===r.original;
}
function releaseTracks(r){
  clearInterval(r.timer);
  for(const track of r.stream?.getTracks()||[])track.stop();
  r.stream=null;
}
function cancelRecording(reason){
  const r=recording;
  if(!r)return;
  recording=null;
  clearTimeout(r.timeout);
  r.abort.abort();
  if(r.mr && r.mr.state!=='inactive'){try{r.mr.stop()}catch{}}
  releaseTracks(r);
  document.body.classList.remove('recording');
  r.chunks.length=0;
  if(!$('input'))return;
  updateSendState();
  if(reason && selected(r.peer,r.epoch))showSendError('Не отправлено: '+reason);
}
function interruptRecording(){
  cancelRecording('голосовое сообщение прервано');
}
function startEncoder(r,formats){
  for(const mime of formats){
    let mr;
    try{
      mr=new MediaRecorder(r.stream,{mimeType:mime});
      mr.ondataavailable=ev=>{
        if(recording!==r||r.mr!==mr||!ev.data?.size)return;
        if(!recorderMatches(mime,ev.data.type))return cancelRecording('формат записи не поддерживается');
        r.size+=ev.data.size;
        if(r.size>8388608)return cancelRecording('запись больше 8 МБ');
        r.chunks.push(ev.data);
      };
      mr.onerror=()=>{if(recording===r&&r.mr===mr)cancelRecording('ошибка записи')};
      mr.onstop=()=>{
        if(recording!==r||r.mr!==mr)return;
        releaseTracks(r);
        clearTimeout(r.timeout);
        if(r.submit && activeVoice(r))transcribe(r);
        else interruptRecording();
      };
      r.mr=mr;
      mr.start(500);
      r.mime=mime;
      return true;
    }catch(e){
      // Retry only an unsupported format, synchronously on the same
      // stream, before any recording has begun. Never retry an upload.
      if(e.name!=='NotSupportedError'||mr&&mr.state!=='inactive')throw e;
    }
  }
  return false;
}
async function startRecording(e){
  if(!e.isTrusted||recording||hasConfirmation()||draftFiles.length||document.hidden||
    gateLocked()||!selected(selectedPeer,generation))return;
  if(!window.isSecureContext||window.top!==window||!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){
    showSendError('Запись голоса недоступна в этом браузере');return;
  }
  hideMenu();showSendError('');
  const r=recording={peer:selectedPeer,epoch:generation,family:receiptScope,
    quote:draftQuote,original:$('input').value,chunks:[],size:0,abort:new AbortController()};
  updateSendState();$('recTime').textContent='0:00';$('recSend').disabled=true;
  document.body.classList.add('recording');voiceHint('Микрофон…');
  try{
    const formats=recordingFormats(MediaRecorder,full);
    if(!formats.length)return cancelRecording('формат записи не поддерживается');
    r.stream=await navigator.mediaDevices.getUserMedia({audio:true});
    if(!activeVoice(r)){releaseTracks(r);if(recording===r)interruptRecording();return}
    if(!startEncoder(r,formats))return cancelRecording('формат записи не поддерживается');
    $('recSend').disabled=false;voiceHint('Идёт запись');
    r.start=performance.now();
    r.timer=setInterval(()=>{
      if(recording!==r)return;
      const n=Math.floor((performance.now()-r.start)/1000);
      $('recTime').textContent=Math.floor(n/60)+':'+String(n%60).padStart(2,'0');
    },250);
    r.timeout=setTimeout(()=>{if(recording===r)cancelRecording('лимит записи — 2 минуты')},120000);
  }catch(e){
    if(recording!==r)return releaseTracks(r);
    cancelRecording(r.stream?'ошибка записи':e.name==='NotAllowedError'?'нет доступа к микрофону':'микрофон недоступен');
  }
}
async function transcribe(r){
  const type=r.mime.split(';')[0],mp4=type==='audio/mp4';
  const audio=new Blob(r.chunks,{type});
  r.chunks.length=0;
  if(!audio.size)return cancelRecording('запись пуста');
  voiceHint('Распознаю…');
  r.timeout=setTimeout(()=>{if(recording===r)cancelRecording('истекло время распознавания')},full?60000:155000);
  try{
    const form=new FormData();
    form.append('peer',r.peer);
    form.append('file',audio,full?(mp4?'voice.m4a':type==='audio/ogg'?'voice.ogg':'voice.weba'):mp4?'voice.mp4':'voice.webm');
    const {status,body}=await fetchJson('/api/voice/stt',{method:'POST',redirect:'error',headers:{...ownerHeaders(r.peer),'X-Chat-ID':crypto.randomUUID()},signal:r.abort.signal,body:form});
    if(recording!==r)return;
    if(!activeVoice(r))return interruptRecording();
    if(status===422)return cancelRecording('не удалось прочитать запись');
    if(status!==200||body?.ok!==true||typeof body.text!=='string'||!body.text.trim())throw Error();
    const answer='🎤 [voice] '+body.text.trim(),message=composeReply(answer,r.quote);
    cancelRecording();
    const error=invalidText(message);
    const pending=!error&&beginAttempt(r.peer,message,[],!!r.quote);
    // A separately typed draft is not part of the microphone gesture.
    // Keep it and its quote intact, even when using the desktop mic.
    if(r.quote&&!r.original){replaceQuote('');updateSendState();rememberComposer()}
    if(!pending){
      recoverDraft(r.peer,answer,[],error||'Not sent · keep this draft',r.quote);return;
    }
    showOwnAttempt(pending);
    await submitAttempt(pending,{method:'POST',headers:{...ownerHeaders(r.peer),'Content-Type':'application/json'},
      body:JSON.stringify({peer:r.peer,message})},{requireVisit:true});
  }catch{if(recording===r)cancelRecording('не удалось распознать речь')}
}
// A second tap at the send position after clearing the draft is not
// a microphone gesture. Keyboard/assistive activation has detail zero.
let lastSendTap=-Infinity;
function noteSendTap(){lastSendTap=performance.now()}
$('micBtn').onclick=e=>{
  if(e.detail && performance.now()-lastSendTap<550)return;
  startRecording(e);
};
$('recCancel').onclick=()=>cancelRecording();
$('recSend').onclick=e=>{
  const r=recording;
  if(!e.isTrusted||!r||r.submit||r.mr?.state!=='recording')return;
  if(!activeVoice(r))return interruptRecording();
  if(performance.now()-r.start>=120000)return cancelRecording('лимит записи — 2 минуты');
  r.submit=true;$('recSend').disabled=true;
  clearTimeout(r.timeout);
  r.timeout=setTimeout(()=>{if(recording===r)cancelRecording('ошибка записи')},8000);
  try{r.mr.stop();releaseTracks(r)}catch{cancelRecording('ошибка записи')}
};
window.addEventListener('gate-local',interruptRecording);
document.addEventListener('keydown',e=>{if(e.key==='Escape')cancelRecording()});
