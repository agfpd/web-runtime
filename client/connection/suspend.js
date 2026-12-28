function suspend(){
  if(press)press.cancel=true;
  stopDownload();
  stopSpeech();
  if(!full){
    noticeEpoch++;
    state.notices=[]; deliveryHighWater.clear();
    $('ntc-list')?.replaceChildren();
    document.body.classList.remove('has-notices');
  }
  applyMode(null);
  closePending();
  cancelRecording();
  confirmation=null;
  if($('confirmControl')?.open)$('confirmControl').close();
  closeDraftPhoto();
  if($('viewer')?.open)$('viewer').close();
}
window.addEventListener('pagehide',suspend);
window.addEventListener('gate-suspend',suspend);
// The gate reopens streams after verifying the same session family. Only
// reconcile receipts here; a transport failure never authorizes another POST.
window.addEventListener('gate-resume',()=>{
  if (full || gateLocked() || !receiptScope) return;
  backgroundAt=0;
  loadNotices();
  scheduleViewport();
  checkPending();
});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden)return;
  if(!continuousTab())return suspend();
  // Never keep the microphone recording after the user leaves the tab.
  cancelRecording();
  stopSpeech();
});
$('lab-logout').addEventListener('click',suspend,true);
function autosize() {
  const input = $('input');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  // Native caret reveal need not include the rounded bottom padding.
  // Keep that padding only when typing at the end, never while editing above.
  if(document.activeElement===input&&input.selectionStart===input.value.length)
    input.scrollTop=input.scrollHeight;
}

async function loadVoiceHealth() {
  try {
    const { status, body } = await fetchJson('/api/voice/health');
    if (status !== 200 || !body.voice) document.body.classList.add('novoice');
  } catch { document.body.classList.add('novoice'); }
}

async function digestHex(value) {
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
}
