import { gateLocked } from '../connection/gate.js';
import { journalMessages } from '../history/journal.js';
import { renderLog } from '../history/reconcile.js';
import { selectedPeer } from '../navigation/select.js';
import { removeCard } from './pending.js';
import { checkPending } from './probe.js';
import { pendingById, pendingRecords, queueAttempt } from './queue.js';
import { matches } from './reconcile.js';
import { $ } from '../ui/dom.js';
export { blockVault, discardAttempt, discardSavedCard, hasVault, openVault, receiptScope, restorePending, savePending, sealAttempt, storageWarning, vaultBlocked };

// Оптимистичный пузырь: показывается СРАЗУ по Enter, до вердикта демона; исчезает,
// когда та же реплика прилетает записанной через SSE (reconcilePending).
// One attempt, one immutable recipient and UUID. Neither a network error nor
// "not found" is proof of non-delivery. Only status reads are repeatable.
const pendingKey = 'web.pending.v1';
let receiptScope = null;
// One device family, one ciphertext per UUID. No shared read-modify-write
// snapshot: two tabs may be sending simultaneously. No attachment bytes.
let vault=null;
function hasVault(){return !!vault}
function vaultBlocked(){return !!vault?.blocked}
function blockVault(){vault={blocked:true};storageWarning()}
function discardSavedCard(p){
  if(!vault)return;
  if(vault.blocked)throw Error();
  const legacy=JSON.parse(sessionStorage.getItem(pendingKey));
  if(legacy?.scope===receiptScope && Array.isArray(legacy.rows)){
    legacy.rows=legacy.rows.filter(row=>row.chatId!==p.chatId);
    sessionStorage.setItem(pendingKey,JSON.stringify(legacy));
  }
  localStorage.removeItem(vault.prefix+p.chatId);
}
window.addEventListener('storage',e=>{
  if(!vault || vault.blocked || e.newValue!==null || !e.key?.startsWith(vault.prefix))return;
  const p=pendingById(e.key.slice(vault.prefix.length));
  if(p && !localStorage.getItem(e.key))removeCard(p);
});
function storageWarning(){
  const el=$('pendingWarning');
  if(el)el.hidden=false;
}
function discardAttempt(p){
  if(!vault || vault.blocked)return;
  try{ localStorage.removeItem(vault.prefix+p.chatId); }catch{storageWarning()}
}
async function sealAttempt(p,replace=false){
  const {prefix,key}=vault;
  const name=prefix+p.chatId, enc=new TextEncoder();
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const {peer,chatId,text,files,at,status}=p;
  const raw=enc.encode(JSON.stringify({peer,chatId,text,files,at,status}));
  const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(name)},key,raw);
  const packed=new Uint8Array(12+cipher.byteLength);
  packed.set(iv);packed.set(new Uint8Array(cipher),12);
  let value='';
  for(let i=0;i<packed.length;i+=8192)value+=String.fromCharCode(...packed.subarray(i,i+8192));
  if(!$('input') || gateLocked())throw Error();
  if(replace && !localStorage.getItem(name))return;
  localStorage.setItem(name,btoa(value));
}
async function openVault(hex,scope){
  const raw=Uint8Array.from(hex.match(/../g),s=>parseInt(s,16));
  const key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt','decrypt']);
  raw.fill(0);
  const prefix='web.pending.v2.'+scope+'.';
  vault={prefix,key};
  const restored=[];
  for(const name of Object.keys(localStorage)){
    if(!name.startsWith(prefix))continue;
    try{
      const packed=Uint8Array.from(atob(localStorage.getItem(name)),c=>c.charCodeAt(0));
      const data=await crypto.subtle.decrypt({name:'AES-GCM',iv:packed.slice(0,12),
        additionalData:new TextEncoder().encode(name)},key,packed.slice(12));
      const p=JSON.parse(new TextDecoder().decode(data));
      if(name!==prefix+p.chatId || !validAttempt(p))throw Error();
      if(localStorage.getItem(name))restored.push(p);
    }catch{storageWarning()}
  }
  return restored;
}
function validAttempt(p){
  return p && typeof p.text==='string' && /^[a-z][a-z0-9-]{0,31}$/.test(p.peer) &&
    typeof p.chatId==='string' && /^[0-9a-f-]{36}$/.test(p.chatId);
}
function savePending() {
  if(vault)return true;
  if (!receiptScope || !document.getElementById('input')) return false;
  try {
    const rows = pendingRecords();
    if (rows.length) sessionStorage.setItem(pendingKey, JSON.stringify({scope:receiptScope,rows}));
    else sessionStorage.removeItem(pendingKey);
    return true;
  } catch { return false; }
}
async function restorePending(scope,rows,current=()=>true) {
  if (receiptScope || !scope) return;
  let legacy;
  try { legacy=JSON.parse(sessionStorage.getItem(pendingKey)); } catch { storageWarning() }
  let migrated=true;
  if(legacy?.scope===scope && Array.isArray(legacy.rows)){
    for(const p of legacy.rows){
      if(!validAttempt(p)||rows.some(x=>x.chatId===p.chatId))continue;
      if(vault)try{await sealAttempt(p)}catch{migrated=false;storageWarning()}
      rows.push(p);
    }
  }
  if(!$('input')||!current())return;
  receiptScope=scope;
  const historyRows=rows.length?journalMessages():[];
  for(const p of rows.sort((a,b)=>a.at-b.at)){
    if(historyRows.some(m=>matches(m,p))){discardAttempt(p);continue}
    queueAttempt({peer:p.peer,chatId:p.chatId,text:p.text,files:Number(p.files)||0,at:p.at,
      status:p.status==='rejected'?'rejected':'unknown'});
  }
  if(vault && migrated)try{sessionStorage.removeItem(pendingKey)}catch{storageWarning()}
  savePending();
  if (selectedPeer) renderLog(true);
  checkPending();
}
