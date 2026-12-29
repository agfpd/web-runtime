import { gateLocked, pausedTab } from './gate.js';
export { recovered, retryPending, retryRead, retryScheduled, watchSource };

// One pending timer per read channel. Only failed GETs and closed
// EventSources participate; never replay sends or compete with CONNECTING.
const retries=new Map();
function retryScheduled(key){return !!retries.get(key)?.timer}
function retryPending(key){return retries.has(key)}
function recovered(key){
  clearTimeout(retries.get(key)?.timer);
  retries.delete(key);
}
function retryRead(key,read){
  const slot=retries.get(key)||{delay:1500};
  slot.read=read;
  if(slot.timer)return;
  retries.set(key,slot);
  slot.timer=setTimeout(()=>{
    slot.timer=null;
    if(!pausedTab()&&!gateLocked())slot.read();
    else retryRead(key,slot.read);
  },slot.delay);
  slot.delay=Math.min(15000,slot.delay*2);
}
function watchSource(key,es,current,reopen){
  es.addEventListener('open',()=>{if(current())recovered(key)});
  es.addEventListener('error',()=>{
    if(current()&&es.readyState===EventSource.CLOSED)
      retryRead(key,()=>{if(current())reopen()});
  });
}
