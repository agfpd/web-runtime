export { activeAttempt, dismissAttempt, dropAttempt, hasAttempt, hasPending, needsDeliveryCheck, pendingById, pendingFor, pendingRecord, pendingRecords, queueAttempt };

// Keep one object per attempt. Async probes use identity, never a
// recycled list index or the text of a newer, possibly identical send.
const pendingAttempts=[];
function pendingFor(peer){return pendingAttempts.filter(p=>p.peer===peer)}
function hasPending(peer){
  return peer===undefined?pendingAttempts.length>0:pendingAttempts.some(p=>p.peer===peer);
}
function hasAttempt(p){return pendingAttempts.includes(p)}
function pendingById(chatId,peer){
  return pendingAttempts.find(p=>p.chatId===chatId&&(peer===undefined||p.peer===peer));
}
function needsDeliveryCheck(peer){
  return pendingAttempts.some(p=>p.peer===peer&&['unknown','rejected'].includes(p.status));
}
function pendingRecord({peer,chatId,text,quoted,files,at,status}){
  return {peer,chatId,text,quoted:quoted===true,files,at,status};
}
function pendingRecords(){return pendingAttempts.map(pendingRecord)}
function queueAttempt(p){pendingAttempts.push(p)}
function dropAttempt(p){
  const index=pendingAttempts.indexOf(p);
  if(index>=0)pendingAttempts.splice(index,1);
}
function dismissAttempt(p,save){
  const index=pendingAttempts.indexOf(p);
  if(index<0)return false;
  pendingAttempts.splice(index,1);
  if(save())return true;
  pendingAttempts.splice(index,0,p);
  return false;
}
function activeAttempt(peer) {
  const candidates=pendingFor(peer).filter(p=>p.status==='sending');
  return candidates.length===1 ? candidates[0].chatId : null;
}
