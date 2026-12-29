import { peerActivity } from '../fleet/activity.js';
import { actionCount } from './actions.mjs';
import { workDuration } from './rows.js';
export { fmtDur, fmtTokens, turnInfo };

function fmtDur(ms) {
  const s = Math.max(1, Math.floor(ms / 1000));
  if (s >= 3600) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  if (s >= 60) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  return s + 's';
}
// BEGIN ACTION METRICS
function fmtTokens(n) {
  return n>=1000 ? (n/1000).toFixed(n>=100000?0:1).replace('.',',')+' тыс. токенов':
    actionCount(n,'токен','токена','токенов');
}
function turnInfo(t,block,isLast) {
  const bits=[];
  if(t.live&&isLast){
    const panel=peerActivity(t.peer);
    const start=panel?.runtime===t.runtime&&Date.parse(panel?.since);
    bits.push(workDuration(Date.now()-(start||t.startedAt)));
  }else{
    const steps=block.steps.filter(x=>!x.step.kind||x.step.kind==='tool').length;
    if(steps)bits.push(actionCount(steps,'действие','действия','действий'));
  }
  if(isLast&&t.tokens)bits.push(fmtTokens(t.tokens));
  return bits.length?' · '+bits.join(' · '):'';
}
// END ACTION METRICS

// BEGIN ACTION HISTORY
