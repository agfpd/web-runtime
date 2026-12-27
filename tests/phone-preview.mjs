// bun tests/phone-preview.mjs [port] [source HTML]. Never proxy the backend.
// The operator must mount ONLY /phone-check/ behind owner-only Access.
import { readFileSync } from 'node:fs'
const root = '/phone-check/'
const source = readFileSync(process.argv[2]==='--export'?'src/client.html':process.argv[3] || 'src/client.html','utf8')
function sandbox() {
  const config = new URLSearchParams(location.search)
  const now = Date.now()
  const wait = ms => new Promise(resolve=>setTimeout(resolve,ms))
  const rows = Array.from({length:32},(_,i)=>({
    personality:i===1?'long-peer-name-for-a-phone-check':'example-'+i,
    intelligence:i>=29?'absent':'artificial',
    last_active_ms:now-i*60000, runtimes:[{runtime:'codex',status:'live',
      warnings:i===0?Array(12).fill('Test warning for this preview.'):[]}]
  }))
  const blocked = new Set()
  window.fetch = async (path,opts={})=>{
    const url=new URL(path,location.href), p=url.pathname, peer=url.searchParams.get('peer')
    if (config.has('slow') && !blocked.has(path) && (p==='/api/fleet/snapshot'||p==='/api/turns'||p==='/api/messages'&&!peer)) {
      blocked.add(path)
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(resolve,16000)
        opts.signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(Error('deadline'))},{once:true})
      })
      if (opts.signal?.aborted) throw Error('deadline')
    }
    if (config.has('error') && !blocked.has(path) && (p==='/api/fleet/snapshot'||p==='/api/turns')) {
      blocked.add(path)
      throw Error('Simulated offline')
    }
    const json=data=>new Response(JSON.stringify(data))
    if (p==='/api/messages') return json({hasOlder:false,messages:!peer?[]:Array.from({length:45},(_,i)=>({
      id:rows.findIndex(r=>r.personality===peer)*100+i+1, peer,ts:new Date(now-(45-i)*10000).toISOString(),
      dir:i%3?'in':'out',text:i===42?'Long text: '+ 'abc'.repeat(150):'Example '+(i+1)+' · Review the layout, then try typing a few lines.'
    }))})
    if (p==='/api/turns') return json({hasOlder:false,turns:[{id:peer+':42',peer,startedAt:now-18000,
      durationMs:1000,inbound:{from:'example-2',fromRuntime:'codex',body:'Synthetic text. '.repeat(80)},steps:[{tool:'IAP',outbound:true,outcome:'accepted',label:'example · telegram',input:'Only an example.'},
        {tool:'Shell',label:'In command: git status',input:'example',output:'x'.repeat(800)}]}]})
    if (p==='/api/fleet/snapshot') return json({peers:rows,version:'preview'})
    if (p.endsWith('/commands')) return json({aliases:[],control:rows.map((r,i)=>({name:'/example'+i,hint:'Test command, disabled'}))})
    if (p==='/api/notices') return json({notices:[{id:'demo',summary:'Example notice',content:'Sample text',atMs:now}]})
    if (p==='/api/approvals') return json({approvals:Array.from({length:config.has('busy')?6:0},(_,i)=>({
      id:'demo'+i,personality:'example',summary:'Sample approval '+i,content:'Sample action',expiresMs:now+300000}))})
    if (p==='/api/meta') return json({owner:'demo',accessProfile:'console-v1'})
    if (p==='/api/voice/health') return json({voice:true})
    if (opts.method==='POST') await wait(650)
    if (p==='/api/send'||p==='/api/send-files') return json({ok:false,status:'rejected',error:'Preview only. Nothing sent.',
      peer:opts.headers['X-Iapeer-Peer'],chatId:opts.headers['X-Chat-ID']})
    return json({ok:false,error:'Preview only. Nothing sent.'})
  }
  window.EventSource=class extends EventTarget {
    constructor(){ super(); this.readyState=1; queueMicrotask(()=>this.onopen?.()) }
    close(){this.readyState=2}
  }
  document.addEventListener('click',e=>{
    if(e.target.closest('#micBtn,#pushBtn,.spk,.apv-btn,a')) {e.stopImmediatePropagation();e.preventDefault()}
  },true)
  document.addEventListener('DOMContentLoaded',()=>{
    // Local geometry only. No content, storage, telemetry, clipboard or log.
    const probe=document.createElement('output')
    Object.assign(probe.style,{position:'fixed',zIndex:90,left:'5%',width:'90%',background:'#112c',color:'white',font:'12px monospace',whiteSpace:'pre-wrap',pointerEvents:'none'})
    const safe=document.createElement('div')
    Object.assign(safe.style,{position:'absolute',visibility:'hidden',padding:'env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'})
    document.body.append(safe,probe)
    function report() {
      if (probe.hidden) return
      const v=visualViewport, f=document.activeElement, c=document.querySelector('#island').getBoundingClientRect()
      const pad=getComputedStyle(safe)
      const round=Math.round
      probe.style.top=(v.offsetTop+Math.min(v.height/3,130))+'px'
      probe.textContent='scale '+v.scale.toFixed(3)+' · DPR '+devicePixelRatio+' · '+(navigator.standalone?'app':'tab')+
        '\nvisible '+round(v.width)+'×'+round(v.height)+' @ '+round(v.offsetLeft)+','+round(v.offsetTop)+
        '\nlayout '+innerWidth+'×'+innerHeight+' · scroll '+round(scrollX)+','+round(scrollY)+
        '\nsafe '+[pad.paddingTop,pad.paddingRight,pad.paddingBottom,pad.paddingLeft].join(' ')+
        '\nfocus '+f.tagName+' '+getComputedStyle(f).fontSize+' · log '+round(document.querySelector('#log').scrollTop)+
        '\nisland edges '+[c.left-v.offsetLeft,v.offsetLeft+v.width-c.right,v.offsetTop+v.height-c.bottom].map(round).join('/')
    }
    probe.hidden=!config.has('inspect')
    document.querySelector('header .title').addEventListener('pointerdown',e=>{ e.preventDefault();probe.hidden=!probe.hidden;report() })
    setInterval(report,250)
    report()
    document.querySelector('#input').placeholder='Preview only'
    document.querySelector('#attachBtn').addEventListener('click',e=>{
      e.stopImmediatePropagation()
      addFiles(Array.from({length:8},(_,n)=>new File(['test'],'Synthetic attachment '+n+'.txt')))
    },true)
    // The client creates the native picker lazily on each selection.
    makePicker=()=>null
    document.querySelector('#pushBtn').hidden=false
    document.querySelector('#pushBtn').textContent='P'
  })
}
const ownSource=readFileSync(import.meta.path,'utf8')
const fixtureSource=ownSource.slice(ownSource.indexOf('function sandbox()'),ownSource.indexOf('const ownSource='))
const html=source.replaceAll('localStorage','previewStorage').replaceAll('sessionStorage','previewStorage')
  .replace('<head>','<head><script>const previewStorage={getItem:()=>null,setItem:()=>{},removeItem:()=>{}};('+fixtureSource+')()</script>')
  .replace('initPush();','/* no push in preview */')
  .replaceAll('navigator.serviceWorker','undefined')
  .replace(/<link rel="(?:icon|apple-touch-icon)"[^>]*>/g,'').replace('/manifest.webmanifest',root+'manifest.webmanifest')
  .replace('content="iapeer"','content="Preview"').replace('>iapeer console<','>Phone preview<')
  .replace('class="title">iapeer console','class="title">Phone preview')
const manifest={id:root,start_url:root,scope:root,display:'standalone',name:'Phone preview',short_name:'Preview'}
if (process.argv[2]==='--export') {
  const {exportPhone} = await import('./phone-static.mjs')
  exportPhone(html,process.argv[3])
  process.exit(0)
}
const server=Bun.serve({hostname:'127.0.0.1',port:Number(process.argv[2]??0),fetch(req){
  const p=new URL(req.url).pathname
  const headers={'cache-control':'no-store','referrer-policy':'no-referrer',
    'permissions-policy':'microphone=(), camera=(), geolocation=()',
    'content-security-policy':"sandbox allow-scripts; default-src 'none'; connect-src 'none'; worker-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; manifest-src 'self'; img-src data:;; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"}
  if(req.method==='GET' && p===root) return new Response(html,{headers:{...headers,'content-type':'text/html;charset=utf-8'}})
  if(req.method==='GET' && p===root+'manifest.webmanifest') return Response.json(manifest,{headers:{...headers,'access-control-allow-origin':'null','access-control-allow-credentials':'true'}})
  return new Response(null,{status:404,headers})
}})
console.log('http://127.0.0.1:'+server.port+root)
