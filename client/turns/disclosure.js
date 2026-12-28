// ── activity summary (панель: «чем занят») ─────────────────────────────────────
// Never put tool bodies in the ledger, browser storage or render caches.
// One visible card at a time. Rebuild/removal invalidates the DOM target.
let detailMode=null, modeVersion=0, detailLease=0, leaseTimer, renewTimer;
// Bodies live only in these DOM nodes. One scroll pin, independent lifetimes.
const disclosures=new Map();
let disclosure=null;
function detailToggle(card){
  return card.querySelector('.iap-details')||card.querySelector('.thdr');
}
function dropDetail(d){
  if(disclosures.get(d.s)!==d)return;
  disclosures.delete(d.s);
  if(disclosure===d)disclosure=null;
  clearTimeout(d.timer);
  d.controller.abort();
  d.card.querySelector('.tbody').replaceChildren();
  d.card.classList.remove('open');
  detailToggle(d.card).setAttribute('aria-expanded','false');
}
function clearDisclosure(t,pause=true){
  clearIap(t,pause);
  if(!disclosures.size)return;
  syncReading();
  for(const d of disclosures.values())if(!t||d.t===t)dropDetail(d);
  preserveReading();
}
const DETAIL_IDLE=30*60*1000;
