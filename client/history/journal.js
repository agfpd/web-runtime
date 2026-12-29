export { journalMessage, journalMessages, lastMsgId, maxMsgIdFor, messagesFor, recordLive, recordPage, refreshOutputRows };

// The unfiltered journal owns ordering, deduplication and the SSE replay
// anchor. Expose snapshots, never the backing array or the membership set.
const messages = [], msgIds = new Set();
let lastMsgId = 0;
function journalMessage(peer,id){return messages.find(m=>m.peer===peer&&m.id===id)}
function journalMessages(){return messages.slice()}
function messagesFor(peer){return messages.filter(m=>m.peer===peer)}
function maxMsgIdFor(peer) {
  let max = 0;
  for (const m of messages) if (m.peer === peer && m.id > max) max = m.id;
  return max;
}

function recordMessage(m) {
  msgIds.add(m.id);
  messages.push(m);
  if (m.id > lastMsgId) lastMsgId = m.id;
}
function recordLive(m) {
  if (msgIds.has(m.id)) return 'duplicate';
  const late = m.id < lastMsgId;
  recordMessage(m);
  if (late) messages.sort((a,b)=>a.id-b.id);
  return late ? 'late' : 'tail';
}

// A duplicate still acknowledges an optimistic send. Notify the caller
// before the row becomes visible, even when a prior read already won.
function recordPage(list,acknowledge) {
  let added = 0;
  for (const m of list) {
    acknowledge(m);
    if (!m || typeof m.id !== 'number' || msgIds.has(m.id)) continue;
    recordMessage(m);
    added++;
  }
  if (added) messages.sort((a, b) => a.id - b.id);
  return added;
}

// Apply the response only to the exact objects seen before the read.
// A replacement is not a new delivery and never advances the cursor.
function refreshOutputRows(peer,pending,body){
  let repaint=false;
  const through=body.hasMore?(body.nextAfter??body.messages.at(-1)?.id):Infinity;
  for(const m of pending){
    const next=body.messages.find(n=>n?.id===m.id&&n.peer===peer&&n.dir==='in'&&
      n.runtime==='codex'&&n.ts===m.ts);
    const i=messages.indexOf(m);
    if(i<0||next?.outputPending||(!next&&!(m.id<=through)))continue;
    messages[i]=next||{...m,outputPending:false};
    repaint=true;
  }
  return repaint;
}
