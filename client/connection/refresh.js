import { trackRefresh } from './health.js';
import { hasHistory } from '../history/pages.js';
import { selectedPeer } from '../navigation/select.js';
import { $ } from '../ui/dom.js';
export { refreshing, waitingOn, waitingOnFleet };

// One delayed signal for bootstrap, the selected chat and interrupted streams.
// The access overlay owns the locked page; no chat data is needed for a hint.
const waiting=new Set(),fleetWaiting=new Set();
function syncFleetIndicator(){
  for(const k of ['fleet','dotFleet']){
    if(fleetWaiting.has(k)&&!(selectedPeer&&hasHistory(selectedPeer)))waiting.add(k);
    else waiting.delete(k);
  }
}
let refreshDelay=0;
function refreshing(key,on){
  const group=key==='fleet'||key==='dotFleet'?fleetWaiting:waiting;
  if(on)group.add(key);else group.delete(key);
  syncFleetIndicator();
  const indicator=$('refreshSpinner');
  if(!indicator)return;
  if(!waiting.size){
    clearTimeout(refreshDelay);refreshDelay=0;
    indicator.hidden=true;
  }else if(!refreshDelay&&indicator.hidden){
    refreshDelay=setTimeout(()=>{
      refreshDelay=0;
      if(waiting.size)indicator.hidden=false;
      trackRefresh();
    },350);
  }
  trackRefresh();
}
function waitingOn(){return [...waiting]}
function waitingOnFleet(){return [...fleetWaiting]}
