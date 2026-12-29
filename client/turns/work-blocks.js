import { actionState } from './actions.mjs';
export { workBlocks };

// Split *after* ledger ordering. No work block may cross a reply, a
// request for a decision, or a bubble. The empty tail takes the key of
// the next action, so opening it before the first tool is not lost.
function workBlocks(items){
  const result=[],lastWork=new Map();
  // A late cause or a resolved permission can absorb a previously open
  // block. Move its choice to the surviving key, not to a second block.
  const absorb=(b,index)=>{
    const opened=b.turn.openBlocks;
    if(!opened?.size)return;
    const prior=b.turn.key+'#'+index;
    if(prior!==b.ref&&opened.delete(prior))opened.add(b.ref);
  };
  const add=(turn,index,outside,startsTurn=false)=>{
    const ref=turn.key+'#'+index+(outside?':message':'');
    const b={kind:'turn',turn,ref,steps:[],outside,startsTurn};
    result.push(b);
    if(!outside)lastWork.set(turn,b);
    return b;
  };
  let live;
  for(const item of items){
    if(item.kind==='msg'){result.push(item);continue}
    const t=item.turn;
    if(t.live)live=t;
    let b;
    const cause=t.inbound;
    if(cause&&(cause.legacyIap?item.startsTurn:item.first===-1))b=add(t,'in',!cause.legacyIap,true);
    for(const entry of item.steps){
      const s=entry.step;
      const outside=s.kind==='text'&&s.phase!=='helper'||
        s.kind==='inbound'&&!s.legacyIap||s.outbound||
        s.tool==='permission'&&actionState(s,t.live)==='pending';
      if(!b||outside||b.outside)b=add(t,entry.idx,!!outside);
      if(!outside)absorb(b,entry.idx);
      b.steps.push(entry);
    }
    if(b&&item.endsTurn)b.endsTurn=true;
  }
  if(live&&(!lastWork.has(live)||lastWork.get(live)!==result.at(-1)))add(live,live.steps.length,false);
  if(live)absorb(lastWork.get(live),live.steps.length);
  for(const b of lastWork.values())b.lastWork=true;
  return result;
}
