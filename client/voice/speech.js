import { gateLocked } from '../connection/gate.js';
import { allowed, feature, full } from '../connection/profile.js';
import { digestHex } from '../connection/transport.js';
import { journalMessage } from '../history/journal.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { $ } from '../ui/dom.js';
import { ICON_SPEAK, ICON_STOP } from '../ui/icons.js';
export { speakMessage, stopSpeech };

let speech=null, speechTimer;
function hideSpeechNotice(){
  clearTimeout(speechTimer);
  if(!$('speechNotice'))return;
  $('speechNotice').hidden=true;$('speechRetry').onclick=null;
  $('speechStatus').textContent='';
}
function speechNotice(message,retry){
  hideSpeechNotice();
  if(!$('speechNotice'))return;
  $('speechStatus').textContent=message;
  $('speechRetry').hidden=!retry;
  $('speechRetry').onclick=retry||null;
  $('speechNotice').hidden=false;
  speechTimer=setTimeout(retry?stopSpeech:hideSpeechNotice,retry?15000:5500);
}
$('speechClose').onclick=()=>stopSpeech();
function stopSpeech(){
  hideSpeechNotice();
  const job=speech;
  if(!job)return;
  speech=null;
  job.abort.abort();
  if(job.context)job.context.close().catch(()=>{});
  if(job.audio){job.audio.pause();URL.revokeObjectURL(job.audio.src)}
  job.btn.classList.remove('busy','playing');job.btn.innerHTML=ICON_SPEAK;job.btn.setAttribute('aria-label',job.btn.title);
}
async function speakMessage(btn,mid) {
  const same=speech?.mid===mid;
  stopSpeech();
  const peer=selectedPeer, scope=receiptScope;
  const m=journalMessage(peer,mid);
  if(same||!m?.text||m.dir!=='in'||m.kind||!feature('tts'))return;
  const job=speech={btn,mid,abort:new AbortController()};
  const valid=()=>speech===job && selectedPeer===peer && receiptScope===scope &&
    !document.hidden && !gateLocked() && allowed(peer) && feature('tts');
  btn.setAttribute('aria-label','Stop reading');btn.classList.add('busy');
  const fail=message=>{
    const show=valid();
    if(job===speech)stopSpeech();
    if(show)speechNotice(message);
  };
  // iOS user activation ends before a remote synthesis completes.
  // Unlock on the original gesture, before digest or network awaits.
  try{
    job.context=new AudioContext();
    job.context.resume().catch(()=>{});
  }catch{}
  const timer=setTimeout(()=>fail('Озвучка заняла слишком много времени'),60000);
  try {
    const headers={'content-type':'application/json'};
    const data=full ? {text:m.text.slice(0,2000)} : {peer,id:mid,digest:await digestHex(m.text)};
    if(!full)Object.assign(headers,{'X-Session-Family':scope,'X-Owner':'1','X-Chat-ID':crypto.randomUUID()});
    if(!valid())return;
    const res=await fetch(full?'/api/voice/tts':'/api/voice/tts-message',{
      method:'POST',headers,body:JSON.stringify(data),signal:job.abort.signal,cache:'no-store',redirect:'error'
    });
    if(!res.ok)return fail(res.status===409?'Ответ изменился. Обновите чат.':res.status===403?'Нет доступа к озвучке':'Не удалось озвучить ответ. Повторите позже.');
    if(!/^audio\/(ogg|mpeg|wav|mp4|webm)(;|$)/i.test(res.headers.get('content-type')))return fail('Неизвестный формат звука');
    const blob=await res.blob();
    if(!valid())return;
    if(!blob.size)return fail('Получена пустая запись');
    const playing=()=>{btn.classList.remove('busy');btn.classList.add('playing');btn.innerHTML=ICON_STOP};
    const ended=()=>{if(job===speech)stopSpeech()};
    if(job.context?.state==='running'){
      try{
        const decoded=await job.context.decodeAudioData(await blob.arrayBuffer());
        if(!valid())return;
        if(job.context.state==='running'){
          const node=job.source=job.context.createBufferSource();
          node.buffer=decoded;node.connect(job.context.destination);
          node.onended=ended;node.start();playing();return;
        }
      }catch{/* Some browsers support the format only in a media element. */}
    }
    const audio=job.audio=new Audio(URL.createObjectURL(blob));
    audio.onended=ended;
    audio.onerror=()=>fail('Не удалось прочитать запись');
    const play=async retry=>{
      if(!valid())return ended();
      hideSpeechNotice();
      try{await audio.play();if(valid())playing()}
      catch(e){
        if(!valid())return;
        if(e.name==='NotAllowedError'&&!retry){
          speechNotice('Запись готова',()=>play(true));
        }else fail('Не удалось воспроизвести запись');
      }
    };
    await play(false);
  } catch {
    fail('Не удалось загрузить звук. Повторите позже.');
  } finally {
    clearTimeout(timer);
    if(job===speech&&!valid())stopSpeech();
  }
}
