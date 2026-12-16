// Deterministic six-file preview. No runtime routes, secrets, storage or network.
// bun tests/phone-preview.mjs --export NEW_DIRECTORY
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

// A generic blue tile with a white phone outline. No photos or embedded metadata.
function icon(size) {
  const u32=n=>{const buf=Buffer.alloc(4);buf.writeUInt32BE(n);return buf}
  function chunk(name,data) {
    const bytes=Buffer.concat([Buffer.from(name),data])
    return Buffer.concat([u32(data.length),bytes,u32(Bun.hash.crc32(bytes))])
  }
  const stride=1+size*3
  const rows=Buffer.alloc(size*stride)
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const a=Math.abs(x/size-.5), b=Math.abs(y/size-.5)
    const white=(a<.21&&b<.34&&(a>.17||b>.30))||(a<.08&&y/size>.73&&y/size<.76)
    rows.writeUIntBE(white?0xffffff:0x166bd0,y*stride+1+x*3,3)
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',Buffer.concat([u32(size),u32(size),Buffer.from([8,2,0,0,0])])),
    chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))])
}
export function exportPhone(html,dir) {
  const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length,3)
  let css=html.match(/<style>([\s\S]*?)<\/style>/)[1].replace(/\/\*[\s\S]*?\*\//g,'')
  css+='\n.rdot:not(.mono){--rt:rgb(0,122,255)}.inrt{color:var(--tint)}.lrow .lrow{gap:4px}\n'
  const index=html.replace(/<!--[\s\S]*?-->/g,'').replace(/<script>[\s\S]*?<\/script>/g,'')
    .replace(/<style>[\s\S]*?<\/style>/,'<link rel="stylesheet" href="/style.css"><script defer src="/app.js"></script>')
    .replace('/phone-check/manifest.webmanifest','/manifest.webmanifest')
    .replace('</head>','<link rel="icon" href="/icon.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png"></head>')
    .replace(/<input id="fileInput"[^>]+>/,'').replaceAll('crossorigin="use-credentials"','')
    .replace('<body>','<body autocomplete="off">').replace('<textarea ','<textarea autocomplete="off" spellcheck="false" ')
  let js=scripts[0][1]+';\n'+scripts[2][1]
  function replaceRange(a,b,value='') {
    const i=js.indexOf(a),j=js.indexOf(b,i)
    assert(i>=0 && j>i,a)
    js=js.slice(0,i)+value+'\n'+js.slice(j)
  }
  // Remove capabilities, not just the buttons that reach them.
  replaceRange('  window.EventSource=',"  document.addEventListener('click'")
  replaceRange('const MD_URL','const SVG_', 'function renderMarkdown(text){return esc(text)}')
  replaceRange('function extOf','function renderMessage','function renderAttachment(){return ""}')
  replaceRange('function disconnectActivity','function fmtDur','function disconnectActivity(){} function connectActivity(){}')
  replaceRange('function connectActivitySummary','function showSendError','function connectActivitySummary(){}')
  if(js.includes('const pendingKey =')) replaceRange('const pendingKey =','function renderLog',
    'function renderPending(){return ""} function restorePending(){} function checkPending(){} function activeAttempt(){return null} function reconcilePending(){return false}')
  replaceRange('async function sendCurrent','function autosize',`
    function sendCurrent(){
      if(state.selected)showSendError('Preview only. Nothing sent.')
    }`)
  replaceRange('// ── voice (','// ── wiring',`
    const rec={mr:null}
    function connectStream(){}
    function connectFleetEvents(){}
    function loadVoiceHealth(){}
  `)
  replaceRange("$('attachBtn').addEventListener","$('cmdBtn').addEventListener")
  replaceRange("$('recSend').addEventListener","$('log').addEventListener('click'")
  replaceRange("$('input').addEventListener('paste'",'const chatEl =',`
    document.addEventListener('drop',e=>e.preventDefault())
    document.addEventListener('dragover',e=>e.preventDefault())
  `)
  replaceRange("chatEl.addEventListener('dragenter'",'// under-bar layout')
  replaceRange('async function decideApproval','// Отсчёт','function decideApproval(){}')
  replaceRange('const pushSupported','const THEME_KEY')
  js=js.replace('window.fetch = async','window.fixture = async')
    .replace('await fetch(path,','await fixture(path,').replaceAll('/api/','/sample/')
    .replaceAll('fetchJson','sampleJson').replaceAll(/iapeer/gi,'demo')
    .replaceAll('document.querySelector(\'#fileInput\').disabled=true','')
    .replace(/console\.warn\([^\n]+/g,'')
    .replace('new File([\'test\'],\'Synthetic attachment \'+n+\'.txt\')', "({size:4,name:'Synthetic attachment '+n+'.txt'})")
    .replace("if (btn) { speakMessage(btn, Number(btn.dataset.mid)); return; }","if (btn) return;")
  js=js.replace(/ style="[^"]*"/g,'').replace("document.querySelector('#pushBtn').textContent='P'", "document.querySelector('#pushBtn').innerHTML=ICON_BELL_OFF")
  js=new Bun.Transpiler({loader:'js',target:'browser',minifyWhitespace:true}).transformSync(js)
  for(const str of [index,css,js]) assert.doesNotMatch(str,/https?:\/\/|\/api\/|serviceWorker|WebSocket|EventSource|\bfetch\(|getUserMedia|localStorage|sessionStorage|indexedDB|\.cookie|console\.|XMLHttpRequest|sendBeacon|\/Users\/|iapeer|arthur|boris|<script>/i)
  const manifest=JSON.stringify({id:'/',scope:'/',start_url:'/',display:'standalone',name:'Phone preview',short_name:'Preview',
    icons:[{src:'/icon.png',sizes:'512x512',type:'image/png'}]})
  mkdirSync(dir,{mode:0o700})
  for(const [name,bytes] of Object.entries({'index.html':index,'app.js':js,'style.css':css,'manifest.webmanifest':manifest,
    'icon.png':icon(512),'apple-touch-icon.png':icon(180)})){
    writeFileSync(join(dir,name),bytes,{flag:'wx',mode:0o600})
    console.log(createHash('sha256').update(bytes).digest('hex'),name)
  }
}
