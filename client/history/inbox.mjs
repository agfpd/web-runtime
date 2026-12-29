export { createInbox, inbox, unreadLabel };

// Seen is a set, not "everything up to the last visible id". A push or a
// jump to the tail can expose a later reply while skipping a whole screen.
function createInbox(){
  const pending=new Map(), observed=new Set();
  let baseline=null, prior=0, head=0, holes=new Set(), changed=()=>{};
  const valid=id=>Number.isSafeInteger(id)&&id>0;
  function open(checkpoint,onChange){
    changed=onChange;
    if(!valid(checkpoint?.head)||!Array.isArray(checkpoint.holes))return;
    baseline=prior=head=checkpoint.head;
    holes=new Set(checkpoint.holes.filter(id=>valid(id)&&id<=head));
  }
  // Only the unscoped initial read and stream are global replay anchors.
  // A fast POST receipt or a scoped history page must not skip another chat.
  function seed(rows){
    if(baseline!==null)return;
    const id=rows.at(-1)?.id;
    if(!valid(id))return;
    baseline=id;
    head=Math.max(head,id);
    changed();
  }
  function receive(m,stream=false){
    const id=m?.id;
    if(!valid(id))return;
    if(stream&&id>head){head=id;changed()}
    // An initial page can beat the first live event to the journal. Its
    // last id is not proof that this document already showed the event.
    const old=stream?id<=prior:baseline===null||id<=baseline;
    if(observed.has(id)||old&&!holes.has(id))return;
    if(m.dir!=='in'||m.kind||!m.peer||m.peer==='iapeer-system'||m.runtime==='core'||
       m.topic==='delivery-acceptance'||m.intelligence==='absent'||m.intelligence==='natural')return;
    observed.add(id);
    holes.add(id);
    if(!pending.has(m.peer))pending.set(m.peer,new Map());
    pending.get(m.peer).set(id,Date.parse(m.ts)||0);
    changed(true);
  }
  function shown(peer,id){
    const rows=pending.get(peer);
    if(!rows?.delete(id))return;
    if(!rows.size)pending.delete(peer);
    holes.delete(id);
    changed(true);
  }
  function first(peer){
    let firstId,earliest;
    for(const [id,t] of pending.get(peer)||[]){
      if(!firstId||t<earliest||t===earliest&&id<firstId){firstId=id;earliest=t}
    }
    return firstId;
  }
  function checkpoint(){
    return {head,holes:[...holes].filter(id=>id<=head).slice(-500)};
  }
  function replayAfter(cold=true){
    if(!cold)return head;
    let after=head;
    for(const id of holes)after=Math.min(after,Math.max(1,id-1));
    return after;
  }
  return {open,seed,receive,shown,first,checkpoint,replayAfter,
    count:peer=>pending.get(peer)?.size||0,
    has:(peer,id)=>!!pending.get(peer)?.has(id)};
}
const inbox=createInbox();
function unreadLabel(n,above){
  const singular=n%10===1&&n%100!==11;
  return (above?'↑ ':'↓ ')+n+(singular?' новое':' новых');
}
