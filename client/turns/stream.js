import { gateLocked } from '../connection/gate.js';
import { allowed, meta } from '../connection/profile.js';
import { recovered, retryRead, watchSource } from '../connection/retries.js';
import { commitHistoryHead, compactHistory, historyCutoff, loadPeerTurns, reconcileHistoryHead } from '../history/pages.js';
import { renderLog } from '../history/reconcile.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { handleActivity } from './replay.js';
import { peerTurns } from './state.js';
export { connectActivity, disconnectActivity, reconnectStalledActivity, rememberActivity };

const act = { es: null, esPeer: null, lastEventAt: 0 };
function reconnectStalledActivity(now,stallMs){
  if (act.es && act.esPeer && now - act.lastEventAt > stallMs) connectActivity(act.esPeer);
}
function disconnectActivity() {
  if (act.es) { act.es.close(); act.es = null; act.esPeer = null; }
}

// The live ring only replays an in-progress turn. On re-open, catch up
// sealed turns out of band, without replacing the visible chat or its
// pagination state. A healthy open stream never causes this read.
const activitySeen=new Set();
function rememberActivity(peer){activitySeen.add(peer)}
async function recoverTurns(peer,source,run){
  const scope=receiptScope;
  const valid=()=>source===act.es&&source.recoveryRun===run&&selectedPeer===peer&&
    receiptScope===scope&&!gateLocked()&&allowed(peer);
  const known=peerTurns(peer);
  const sealed=known.filter(t=>!t.live&&!t.incomplete).at(-1);
  const floor=known.reduce((at,t)=>t.live||t.incomplete?Math.min(at,t.startedAt):at,sealed?.startedAt??historyCutoff(peer)??0);
  const gap={valid,floor,pages:[],stop:floor===sealed?.startedAt?sealed.key:null};
  let ok=false;
  try{
    // One scoped head, then enough pages for the full 2000-turn store.
    const maxPages=compactHistory(meta)?41:11;
    for(let page=0;valid()&&page<maxPages;page++){
      if(!await loadPeerTurns(peer,page>0,gap))break;
      if(!gap.more){ok=true;break}
    }
  }catch{}
  if(!valid())return;
  if(gap.changed)renderLog(true);
  if(ok){if(gap.head)commitHistoryHead(peer,gap.head);recovered('turn-gap')}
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
    if(activitySeen.has(peer)&&meta?.turnPage===12){
      const run=source.recoveryRun={};
      const reconcile=head=>{
        if(source!==act.es||source.recoveryRun!==run||run.done)return;
        run.done=true;
        // A head can beat the transferred GET. Compare once against its
        // actual revision instead of racing it with another turns read.
        if(typeof head!=='string'||!/^[a-f0-9]{32}$/.test(head))head=null;
        const valid=()=>source===act.es&&source.recoveryRun===run&&!gateLocked();
        reconcileHistoryHead(peer,head,valid,()=>recoverTurns(peer,source,run));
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
