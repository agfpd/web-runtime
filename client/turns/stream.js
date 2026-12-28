function disconnectActivity() {
  if (act.es) { act.es.close(); act.es = null; act.esPeer = null; }
}

// The live ring only replays an in-progress turn. On re-open, catch up
// sealed turns out of band, without replacing the visible chat or its
// pagination state. A healthy open stream never causes this read.
const activitySeen=new Set();
async function recoverTurns(peer,source,run){
  const scope=receiptScope;
  const valid=()=>source===act.es&&source.recoveryRun===run&&state.selected===peer&&
    receiptScope===scope&&!gateLocked()&&allowed(peer);
  const known=state.turns[peer]||[];
  const sealed=known.filter(t=>!t.live&&!t.incomplete).at(-1);
  const floor=known.reduce((at,t)=>t.live||t.incomplete?Math.min(at,t.startedAt):at,sealed?.startedAt??state.cutoff[peer]??0);
  const gap={valid,floor,pages:[],stop:floor===sealed?.startedAt?sealed.key:null};
  let ok=false;
  try{
    // One scoped head, then enough pages for the full 2000-turn store.
    const maxPages=compactHistory(state.meta)?41:11;
    for(let page=0;valid()&&page<maxPages;page++){
      if(!await loadPeerTurns(peer,page>0,gap))break;
      if(!gap.more){ok=true;break}
    }
  }catch{}
  if(!valid())return;
  if(gap.changed)renderLog(true);
  if(ok){if(gap.head)state.heads.set(peer,gap.head);recovered('turn-gap')}
  else if(gap.denied)recovered('turn-gap'); // wait for a verified reopen, never probe other limits
  else retryRead('turn-gap',()=>{if(valid())recoverTurns(peer,source,run)});
}
function connectActivity(peer) {
  if (gateLocked()) return;
  disconnectActivity();
  // Живой ход НЕ выбрасываем: replay-кольцо движка пересоберёт его НА МЕСТЕ по
  // turnId (handleActivity), а реплей запечатанного хода молча гасится там же.
  // Прежний pop терял ранние шаги, когда кольцо было усечено потолком.
  act.es = new EventSource('/api/activity?peer=' + encodeURIComponent(peer));
  act.esPeer = peer;
  const source=act.es;
  source.addEventListener('open',()=>{
    if(source!==act.es||gateLocked())return;
    if(activitySeen.has(peer)&&state.meta?.turnPage===12){
      const run=source.recoveryRun={};
      const reconcile=async head=>{
        if(source!==act.es||source.recoveryRun!==run||run.done)return;
        run.done=true;
        // A head can beat the transferred GET. Compare once against its
        // actual revision instead of racing it with another turns read.
        if(typeof head!=='string'||!/^[a-f0-9]{32}$/.test(head))head=null;
        const job=historyFlight;
        if(job?.peer===peer){
          if(!await job.actions||source!==act.es||source.recoveryRun!==run||gateLocked())return;
          const prior=state.heads.get(peer);
          if(historyFlight===job&&prior&&head&&prior.slice(0,16)!==head.slice(0,16)){
            // The outstanding scoped text could carry the old cutoff.
            cancelHistory();loadPeerHistory(peer);return;
          }
          // A missing hint is not evidence of rollover. Do not abort a
          // useful GET on the 650 ms timer; reconcile after its boundary.
          if(!head||!prior){
            await job.messages;
            if(source!==act.es||source.recoveryRun!==run||gateLocked()||!state.historyLoaded[peer])return;
          }
        }
        if(!head||state.heads.get(peer)!==head)recoverTurns(peer,source,run);
      };
      source.addEventListener('turn-head',event=>{
        try{reconcile(JSON.parse(event.data).head)}catch{reconcile(null)}
      },{once:true});
      setTimeout(()=>reconcile(null),650);
    }
    activitySeen.add(peer);
  });
  watchSource('activity',source,()=>act.es===source,()=>connectActivity(peer));
  act.lastEventAt = Date.now();
  act.es.addEventListener('hb', () => { act.lastEventAt = Date.now(); });
  act.es.addEventListener('activity', ev => {
    if(source!==act.es||gateLocked())return;
    act.lastEventAt = Date.now();
    let e; try { e = JSON.parse(ev.data); } catch { return; }
    handleActivity(e);
  });
}
