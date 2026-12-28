function resetPanel(){
  state.activitySummary=Object.create(null);
  if($('peers'))renderPeers();
}
function clearLabels(){
  let changed=false;
  for(const s of Object.values(state.activitySummary))if(s.label){delete s.label;changed=true}
  if(changed&&$('peers'))renderPeers();
}
async function currentLabel(s){
  if(!s.tool||!s.since||!detailMode?.enabled||!modeVisible()||!allowed(s.peer))return;
  const revision=detailMode.revision;
  const info=await detailRequest('/api/current-tool',{peer:s.peer,revision});
  if(!info||!modeVisible()||!detailMode?.enabled||revision!==detailMode.revision||detailLease<=Date.now()||
     s!==state.activitySummary[s.peer]||info.peer!==s.peer||info.since!==s.since||info.revision!==revision||info.tool!==s.tool)return;
  if(typeof info.label==='string'){s.label=info.label;renderPeers()}
}
let summaryStream;
function connectActivitySummary() {
  if (gateLocked()) return;
  summaryStream?.close();
  resetPanel();
  const es = summaryStream = new EventSource('/api/activity/summary');
  watchSource('summary',es,()=>summaryStream===es,connectActivitySummary);
  if(state.meta?.toolDetails){
    es.addEventListener('detail-mode',ev=>{
      if(es!==summaryStream||!modeVisible())return;
      try{applyMode(JSON.parse(ev.data))}catch{applyMode(null)}
    });
    es.addEventListener('detail-pulse',ev=>{
      if(es!==summaryStream||!continuousTab()||typeof window.gatePulse!=='function')return;
      try{
        const data=JSON.parse(ev.data);
        if(typeof data?.enabled!=='boolean'||!/^[a-f0-9]{32}$/.test(data?.revision)||!Number.isSafeInteger(data.at))return;
        if(window.gatePulse(es,data)!==true||!Number.isFinite(data.age)||data.age<0||Math.ceil(data.age)>=PULSE_LIMIT)return;
        if(modeVisible())applyMode({enabled:data.enabled,revision:data.revision},Math.ceil(data.age));
      }catch{} // Invalid frames cannot extend either deadline.
    });
    es.addEventListener('error',()=>{
      if(es!==summaryStream)return;
      if(!continuousTab()||typeof window.gatePulse!=='function')applyMode(null);
      else window.gatePulseLost?.(es);
    });
    readMode();
  }
  es.addEventListener('error',()=>{if(es===summaryStream)resetPanel()});
  es.addEventListener('summary', ev => {
    if(es!==summaryStream||gateLocked())return;
    try {
      const parsed = JSON.parse(ev.data);
      state.activitySummary = Object.create(null);
      for(const s of parsed.peers||[]){
        if(!s.busy)continue;
        delete s.label;
        state.activitySummary[s.peer]=s;
        currentLabel(s);
      }
      renderPeers();
    } catch {}
  });
}
