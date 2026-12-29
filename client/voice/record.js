import { hideMenu, invalidText } from '../composer/commands.js';
import { draftFiles, recoverDraft, rememberComposer, showSendError } from '../composer/drafts.js';
import { hasConfirmation, updateSendState } from '../composer/send.js';
import { generation, selected } from '../composer/visit.js';
import { full, ownerHeaders } from '../connection/profile.js';
import { fetchJson } from '../connection/transport.js';
import { selectedPeer } from '../navigation/select.js';
import { beginAttempt } from '../receipts/reconcile.js';
import { submitAttempt } from '../receipts/submit.js';
import { showOwnAttempt } from '../receipts/tail.js';
import { $ } from '../ui/dom.js';
export { cancelRecording, isRecording, loadVoiceHealth, noteSendTap };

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
  return recording===r && selected(r.peer,r.epoch) && !document.hidden &&
    document.body.style.visibility!=='hidden' && !!$('lab-logout');
}
function releaseTracks(r){
  clearInterval(r.timer);clearTimeout(r.timeout);
  for(const track of r.stream?.getTracks()||[])track.stop();
}
function cancelRecording(reason){
  const r=recording;
  if(!r)return;
  recording=null;
  r.abort.abort();
  if(r.mr && r.mr.state!=='inactive'){try{r.mr.stop()}catch{}}
  releaseTracks(r);
  document.body.classList.remove('recording');
  r.chunks.length=0;
  if(!$('input'))return;
  updateSendState();
  if(reason && selected(r.peer,r.epoch))showSendError(reason);
}
async function startRecording(e){
  if(!e.isTrusted||!window.isSecureContext||window.top!==window||recording||hasConfirmation()||
    draftFiles.length||document.hidden||!selected(selectedPeer,generation))return;
  if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){showSendError('Microphone unavailable in this browser');return}
  const mime=(full?['audio/ogg;codecs=opus','audio/webm;codecs=opus','audio/webm','audio/mp4']:['audio/mp4','audio/webm;codecs=opus','audio/webm']).find(t=>MediaRecorder.isTypeSupported(t));
  if(!mime){showSendError('MP4 or WebM recording required');return}
  hideMenu();showSendError('');
  const r=recording={peer:selectedPeer,epoch:generation,mime,chunks:[],size:0,abort:new AbortController()};
  updateSendState();$('recTime').textContent='0:00';$('recSend').disabled=true;
  document.body.classList.add('recording');voiceHint('Microphone…');
  try{
    r.stream=await navigator.mediaDevices.getUserMedia({audio:true});
    if(!activeVoice(r)){releaseTracks(r);if(recording===r)cancelRecording();return}
    const mr=r.mr=new MediaRecorder(r.stream,{mimeType:mime});
    mr.ondataavailable=ev=>{
      if(recording!==r||!ev.data?.size)return;
      r.size+=ev.data.size;
      if(r.size>8388608){cancelRecording('Recording too large · not sent');return}
      r.chunks.push(ev.data);
    };
    mr.onerror=()=>{if(recording===r)cancelRecording('Recording failed · not sent')};
    mr.onstop=()=>{
      releaseTracks(r);
      if(r.submit && activeVoice(r))transcribe(r);
      else if(recording===r)cancelRecording('Recording stopped · not sent');
    };
    mr.start(500);
    $('recSend').disabled=false;voiceHint('Recording…');
    r.start=performance.now();
    r.timer=setInterval(()=>{
      if(recording!==r)return;
      const n=Math.floor((performance.now()-r.start)/1000);
      $('recTime').textContent=Math.floor(n/60)+':'+String(n%60).padStart(2,'0');
    },250);
    r.timeout=setTimeout(()=>{if(recording===r)cancelRecording('2 min limit reached · not sent')},120000);
  }catch{
    if(recording===r)cancelRecording('Microphone denied or unavailable · not sent');
    else releaseTracks(r);
  }
}
async function transcribe(r){
  const mp4=r.mime.startsWith('audio/mp4');
  const audio=new Blob(r.chunks,{type:r.mime.includes('ogg')?'audio/ogg':mp4?'audio/mp4':'audio/webm'});
  r.chunks.length=0;
  if(!audio.size){cancelRecording('Empty recording · not sent');return}
  voiceHint('Transcribing…');
  r.timeout=setTimeout(()=>r.abort.abort(new DOMException('Deadline','TimeoutError')),full?60000:155000);
  try{
    const form=new FormData();
    form.append('peer',r.peer);form.append('file',audio,full?(mp4?'voice.m4a':r.mime.includes('ogg')?'voice.ogg':'voice.weba'):mp4?'voice.mp4':'voice.webm');
    const {status,body}=await fetchJson('/api/voice/stt',{method:'POST',headers:{...ownerHeaders(r.peer),'X-Chat-ID':crypto.randomUUID()},signal:r.abort.signal,body:form});
    if(!activeVoice(r)||r.abort.signal.aborted)throw Error();
    if(status!==200||body?.ok!==true||typeof body.text!=='string'||!body.text.trim())throw Error();
    const message='🎤 [voice] '+body.text.trim();
    cancelRecording();
    const error=invalidText(message);
    const pending=!error&&beginAttempt(r.peer,message,[]);
    if(!pending){
      rememberComposer();recoverDraft(r.peer,message,[],error||'Not sent · keep this draft');return;
    }
    showOwnAttempt(pending);
    await submitAttempt(pending,{method:'POST',headers:{...ownerHeaders(r.peer),'Content-Type':'application/json'},
      body:JSON.stringify({peer:r.peer,message})});
  }catch{if(recording===r)cancelRecording('Transcription failed · not sent')}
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
  if(!e.isTrusted||!r||!activeVoice(r)||r.submit||r.mr?.state!=='recording')return;
  if(performance.now()-r.start>=120000){cancelRecording('2 min limit reached · not sent');return}
  r.submit=true;$('recSend').disabled=true;
  try{r.mr.stop();releaseTracks(r)}catch{cancelRecording('Recording failed · not sent')}
};
document.addEventListener('keydown',e=>{if(e.key==='Escape')cancelRecording()});
