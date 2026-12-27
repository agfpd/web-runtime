import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { HistoryStore, TurnStore, type StoredTurn } from '../src/history.ts'
import { MessageHub, startConsoleServer } from '../src/server.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-history-pages-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
const turn = (i: number): StoredTurn => ({
  id: `boris:${i}`, peer: 'boris', runtime: 'codex', startedAt: i, endedAt: i + 1,
  afterId: 0, durationMs: 1, tokens: null,
  steps: [{ kind: 'inbound', at: i, from: 'doc', fromRuntime: 'claude', body: `reply ${i}` }],
})

describe('HTTP history pagination', () => {
  test('in-memory fallback exposes exhaustion instead of infinite earlier requests', async () => {
    const hub = new MessageHub()
    for (let i = 1; i <= 3; i++) hub.record({ peer: 'boris', ts: new Date(i).toISOString(), text: `m${i}`, dir: 'in' })
    const srv = startConsoleServer({ port: 0, owner: 'arthur', hub,
      env: { IAPEER_ROOT: tmp, IAPEER_TEST_SANDBOX: '1' }, send: async () => ({ ok: true }) })
    try {
      const get = (query: string) => fetch(`http://127.0.0.1:${srv.port}/api/messages?peer=boris${query}`).then(r => r.json()) as Promise<any>
      expect((await get('&limit=2')).hasOlder).toBe(true)
      const last = await get('&before=2')
      expect(last.messages.map((m: any) => m.id)).toEqual([1])
      expect(last.hasOlder).toBe(false)
    } finally { srv.stop(true) }
  })
  test('out-of-order completion and equal timestamps lose no rows at page boundaries', async () => {
    const turns = new TurnStore(join(tmp, 'tied-turns'))
    // Completion order is not start order; multiple runtime endpoints can overlap.
    for (let i = 402; i >= 1; i--) turns.append({ ...turn(i), startedAt: 100,
      id: `boris:${String(i).padStart(4, '0')}` })
    const srv = startConsoleServer({ port: 0, owner: 'arthur', hub: new MessageHub(), turns,
      env: { IAPEER_ROOT: tmp, IAPEER_TEST_SANDBOX: '1' }, sessionStarts: () => [], send: async () => ({ ok: true }) })
    try {
      const seen: string[] = []
      let query = ''
      for (let page = 0; page < 4; page++) {
        const body = await fetch(`http://127.0.0.1:${srv.port}/api/turns?peer=boris${query}`).then(r => r.json()) as any
        seen.unshift(...body.turns.map((t: StoredTurn) => t.id))
        if (!body.hasOlder) break
        const oldest = body.turns[0]
        query = `&before=${oldest.startedAt}&beforeId=${encodeURIComponent(oldest.id)}`
      }
      expect(seen).toEqual(Array.from({ length: 402 }, (_, i) => `boris:${String(i + 1).padStart(4, '0')}`))
    } finally { srv.stop(true) }
  })
  test('more than 1000 messages / 200 turns: every retained row reachable, even without session cutoffs', async () => {
    const store = new HistoryStore(join(tmp, 'messages'))
    const turns = new TurnStore(join(tmp, 'turns'))
    for (let i = 1; i <= 1002; i++) store.append({ id: i, peer: 'boris', ts: new Date(i).toISOString(), text: `m${i}`, dir: 'in' })
    for (let i = 1; i <= 402; i++) turns.append(turn(i))
    const srv = startConsoleServer({ port: 0, owner: 'arthur', hub: new MessageHub(), store, turns,
      env: { IAPEER_ROOT: tmp, IAPEER_TEST_SANDBOX: '1' }, sessionStarts: () => [], send: async () => ({ ok: true }) })
    try {
      const get = (path: string) => fetch(`http://127.0.0.1:${srv.port}${path}`).then(r => r.json()) as Promise<any>
      const first = await get('/api/messages?peer=boris&scope=sessions')
      const small = await get('/api/messages?peer=boris&scope=sessions&limit=40')
      expect(small.messages.length).toBe(40)
      expect(small.messages[0].id).toBe(963)
      expect(small.hasOlder).toBe(true)
      const earlier = await get('/api/messages?peer=boris&limit=1000&before=963')
      expect(earlier.messages.length).toBe(962)
      expect(first.messages.length).toBe(1000)
      expect(first.hasOlder).toBe(true) // used to be false when cutoff=null
      const rest = await get(`/api/messages?peer=boris&limit=1000&before=${first.messages[0].id}`)
      expect(rest.messages.map((m: any) => m.id)).toEqual([1, 2])
      expect(rest.hasOlder).toBe(false)
      const seen: number[] = []
      let query = '&scope=sessions'
      for (let page = 0; page < 4; page++) {
        const body = await get('/api/turns?peer=boris' + query)
        seen.unshift(...body.turns.map((t: StoredTurn) => t.startedAt))
        if (!body.hasOlder) break
        query = '&before=' + body.turns[0].startedAt
      }
      expect(seen).toEqual(Array.from({ length: 402 }, (_, i) => i + 1))
      const empty = await get('/api/turns?peer=boris&before=1')
      expect(empty).toEqual({ turns: [], hasOlder: false })
      // Same server, now using actual client cursor state and negotiated sizes.
      const {messagePage,turnPage,olderMessagePage,olderTurnPage}=await get('/api/meta')
      expect([messagePage,turnPage,olderMessagePage,olderTurnPage]).toEqual([40,12,250,50])
      const urls:string[]=[]
      const c=client(async path=>{
        urls.push(path)
        return {status:200,body:await get(path)}
      })
      c.state.meta={messagePage,turnPage,olderMessagePage,olderTurnPage}
      await c.loadPeerHistory('boris')
      for(let i=0;i<9&&c.hasOlderHistory('boris');i++)await c.loadOlder()
      expect(c.hasOlderHistory('boris')).toBe(false)
      expect(urls.filter(x=>x.includes('&limit=250&before='))).toHaveLength(4)
      expect(urls.filter(x=>x.includes('&limit=50&before=')&&x.includes('&beforeId='))).toHaveLength(8)
      expect(c.state.messages.map((m:any)=>m.id)).toEqual(Array.from({length:1002},(_,i)=>i+1))
      expect(c.state.turns.boris.map((t:any)=>t.startedAt)).toEqual(seen)
    } finally { srv.stop(true) }
  })

  test('empty last sessions still advertise earlier agent-only IAP turns', async () => {
    const turns = new TurnStore(join(tmp, 'old-turns'))
    turns.append(turn(100))
    const srv = startConsoleServer({ port: 0, owner: 'arthur', hub: new MessageHub(), turns,
      env: { IAPEER_ROOT: tmp, IAPEER_TEST_SANDBOX: '1' }, sessionStarts: () => [1000], send: async () => ({ ok: true }) })
    try {
      const page = await fetch(`http://127.0.0.1:${srv.port}/api/turns?peer=boris&scope=sessions`).then(r => r.json()) as any
      expect(page).toEqual({ turns: [], hasOlder: true })
    } finally { srv.stop(true) }
  })
})

// Execute the shipped client functions with controlled network/DOM seams. This
// verifies state transitions, not a grep of implementation or a browser smoke.
const html = readFileSync(join(import.meta.dir, '../src/client.html'), 'utf8')
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
function extract(name: string): string {
  const start = script.search(new RegExp(`(?:async )?function ${name}\\(`))
  if (start < 0) throw new Error(`missing ${name}`)
  let depth = 0
  for (let i = script.indexOf('{', start); i < script.length; i++) {
    if (script[i] === '{') depth++
    else if (script[i] === '}') {
      depth--
      if (depth === 0) return script.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced ${name}`)
}

const turnReader=extract('compactHistory')+extract('restoreTurn')+extract('loadPeerTurns')
function client(fetchJson: (url: string) => Promise<any>) {
  const state = {
    selected: 'boris', messages: [], msgIds: new Set(), lastMsgId: 0, turns: {},
    noOlder: {}, noOlderTurns: {}, olderBefore: {}, olderTurnsBefore: {},
    olderTurnsBeforeId: {}, loadingOlder: {}, historyError: {}, showAll: {},
    localScopes: new Map(), historyLoaded: {}, historyLoading: {}, historyLoadError: {}, sessionStarts: {}, cutoff: {},
  } as any
  const log = { scrollHeight: 100, scrollTop: 20 }
  const renderPeers: string[] = []
  const functions = `
    let historyFlight=null;
    const receiptScope='test-family',readGeneration=0,snapshotAllowed=()=>true,allowed=()=>true;
    const refreshing=()=>{},recovered=()=>{};
  `+turnReader+['mergeMessages','loadRecent','scopedMessages','scopedTurns','beginHistory',
    'loadPeerHistory','hasOlderHistory','loadOlder'].map(extract).join('\n')
  const api = new Function('state', 'fetchJson', '$', 'renderLog', 'liveTurn', functions + '\nreturn { loadRecent, loadPeerHistory, loadOlder, hasOlderHistory };')(
    state, fetchJson, () => log, () => renderPeers.push(state.selected), () => null,
  )
  return { ...api, state, log, renderPeers }
}

describe('client history pagination', () => {
  test('a denied earlier page never probes the other size or advances its cursor',async()=>{
    for(const messages of [true,false]){
      const urls:string[]=[]
      const c=client(async url=>{urls.push(url);return {status:403}})
      c.state.meta={olderMessagePage:250,olderTurnPage:50}
      c.state.noOlder.boris=!messages
      c.state.olderBefore.boris=111
      c.state.olderTurnsBefore.boris=5
      c.state.olderTurnsBeforeId.boris='boris:5'
      await c.loadOlder()
      await c.loadOlder()
      expect(urls).toEqual([messages?'/api/messages?peer=boris&limit=250&before=111':
        '/api/turns?peer=boris&limit=50&before=5&beforeId=boris%3A5'])
      expect(c.state.historyError.boris).toBe('denied')
      expect(c.state.showAll.boris).toBeFalsy()
      expect(c.state.olderBefore.boris).toBe(111)
      expect(c.state.olderTurnsBefore.boris).toBe(5)
    }
  })
  test('an absent or partial opt-in keeps both legacy sizes, also without cursors',async()=>{
    for(const meta of [{},{olderMessagePage:250},{olderTurnPage:50},{olderTurnPage:50,olderMessagePage:249}]){
      const urls:string[]=[]
      const c=client(async url=>{urls.push(url);return {status:200,body:{messages:[],turns:[]}}})
      c.state.meta=meta
      await c.loadOlder()
      expect(urls).toEqual(['/api/messages?peer=boris&limit=1000','/api/turns?peer=boris&limit=200'])
    }
  })
  test('late prefetch invalidates a visible ledger before the same SSE id is skipped', async () => {
    const rows=[{peer:'boris',id:52,dir:'in',text:'Ок.'}]
    const c=client(async()=>({status:200,body:{messages:rows}}))
    c.state.historyLoaded.boris=true
    await c.loadRecent()
    await c.loadRecent()
    expect(c.state.messages).toEqual(rows)
    expect(c.renderPeers).toEqual(['boris'])
  })

  test('only the delivered copy within this peer and turn supersedes a public final or receipt preview',()=>{
    const text='Ок.',at=5000
    const step={kind:'text',phase:'final_answer',text,at}
    const receipt={outbound:true,outcome:'accepted',label:'demo · web',input:text,at}
    const t={key:'alpha:4000',afterId:40,startedAt:4000,runtime:'codex',steps:[step,receipt]}
    const next={key:'alpha:8000',afterId:42,startedAt:8000,runtime:'codex',steps:[]}
    const m={peer:'alpha',runtime:'codex',dir:'in',text,id:41,ts:new Date(at+1500).toISOString()}
    const state={meta:{owner:'demo'},messages:[m],turns:{alpha:[t,next]},showAll:{},cutoff:{}}
    const fns=['ledgerMessages','replyText','deliveredCopy','replacesReply','hasDeliveredReply'].map(extract).join('\n')
    const api=new Function('state',fns+'\nreturn {replacesReply,hasDeliveredReply}')(state)
    for(const patch of [{peer:'beta'},{runtime:'claude'},{dir:'out'},{kind:'system'},{text:'ок'},
        {id:t.afterId},{ts:new Date(next.startedAt).toISOString()},{ts:'n/a'}]){
      const other={...m,...patch}
      state.messages=[other]
      expect(api.hasDeliveredReply(step,t.key)).toBe(false)
      expect(api.replacesReply(other)).toBeFalsy()
    }
    state.messages=[m]
    expect(api.replacesReply(m)).toBe(true)
    expect(api.hasDeliveredReply(step,t.key)).toBe(true)
    expect(api.hasDeliveredReply(receipt,t.key)).toBe(true)
    for(const other of [{...step,phase:'commentary'},{...step,textTruncated:true},{...step,at:undefined},
        {...receipt,label:'reviewer · web'},{...receipt,outcome:'pending'},{...receipt,inputTruncated:true}])
      expect(api.hasDeliveredReply(other,t.key)).toBe(false)
    for(const value of ['[Restricted]','[restricted]']){
      state.messages=[{...m,text:value}]
      expect(api.hasDeliveredReply({...step,text:value},t.key)).toBe(false)
    }

    // A mid-turn owner follow-up moves the stored anchor beyond an
    // already-delivered response (also exercised with a real album in history-lab).
    const followup={...m,id:42,dir:'out',text:'И ещё…',ts:new Date(7000).toISOString()}
    state.turns.alpha=[{...t,afterId:followup.id,steps:[receipt]},next]
    state.messages=[m,followup]
    expect(api.hasDeliveredReply(receipt,t.key)).toBe(true)
    expect(api.replacesReply(m)).toBe(true)
    expect(api.hasDeliveredReply(step,t.key)).toBe(false)
    for(const rows of [[m],[m,{...followup,dir:'in'}],[m,{...followup,ts:new Date(next.startedAt).toISOString()}],
      [{...m,ts:new Date(t.startedAt-1).toISOString()},followup],[m,{...followup,ts:new Date(at).toISOString()}]]){
      state.messages=rows
      expect(api.hasDeliveredReply(receipt,t.key)).toBe(false)
    }
  })

  test('only scoped history with a consistent server boundary qualifies for local switching', async () => {
    const messages = [{ id: 7, peer: 'boris' }]
    let page: object = { messages }
    const c = client(async url => ({ status: 200, body: url.startsWith('/api/turns') ? { turns: [] } : page }))
    c.state.meta = { sessionFamily: 'test-family' }
    await c.loadRecent()
    expect(c.state.messages).toHaveLength(1)
    expect(c.state.localScopes.size).toBe(0)
    for (const invalid of [
      { messages },
      { messages, sessionStarts: [3, 2] },
      { messages, sessionStarts: [3, 2], cutoff: 3 },
      { messages: [{ id: 8, peer: 'other' }], sessionStarts: [] },
    ]) {
      page = invalid
      await c.loadPeerHistory('boris')
      expect(c.state.historyLoadError.boris).toBe(true)
      expect(c.state.localScopes.size).toBe(0)
      expect(c.state.messages).toHaveLength(1)
    }
    page = { messages, sessionStarts: [3, 2], cutoff: 2 }
    await c.loadPeerHistory('boris')
    expect(c.state.localScopes.get('boris')).toBe('test-family')
    expect(c.state.historyLoaded.boris).toBe(true)
    expect(c.state.cutoff.boris).toBe(2)
    page = { messages: [], sessionStarts: [] }
    c.state.selected='other'
    await c.loadPeerHistory('other')
    expect(c.state.localScopes.get('other')).toBe('test-family')
  })
  test('turn requests carry the timestamp tie-breaker from the previous page', async () => {
    const urls: string[] = []
    const c = client(async url => {
      urls.push(url)
      return { status: 200, body: { turns: [turn(100)], hasOlder: true } }
    })
    c.state.noOlder.boris = true
    await c.loadOlder()
    await c.loadOlder()
    expect(urls[1]).toContain('&before=100&beforeId=boris%3A100')
  })
  test('failed optional prefetch resolves so stream bootstrap can continue', async () => {
    const c = client(async () => { throw new Error('offline') })
    let continued = false
    await c.loadRecent().then(() => { continued = true })
    expect(continued).toBe(true)
  })
  test('initial message/turn failure is retryable rather than an eternal loading view', async () => {
    let fail = true
    const c = client(async url => {
      if (fail && url.includes('/api/turns')) throw new Error('offline')
      return { status: 200, body: { messages: [], turns: [], hasOlder: false } }
    })
    await c.loadPeerHistory('boris')
    expect(c.state.historyLoadError.boris).toBe(true)
    expect(c.state.historyLoading.boris).toBe(false)
    expect(c.state.historyLoaded.boris).toBeUndefined()
    fail = false
    await c.loadPeerHistory('boris')
    expect(c.state.historyLoadError.boris).toBe(false)
    expect(c.state.historyLoaded.boris).toBe(true)
  })
  test('scoped messages can be read before actions, including a failed action request', async () => {
    let finish!: () => void
    const waiting = new Promise<void>(resolve => { finish = resolve })
    const c = client(async url => {
      if (url.endsWith('&scope=sessions&limit=12')) {
        await waiting
        return { status: 403 } // terminal; transient failures retry only this GET
      }
      if (!url.endsWith('&scope=sessions&limit=40')) throw new Error('unexpected request')
      return { status: 200, body: { messages: [{ id: 7, peer: 'boris' }], cutoff: 123 } }
    })
    c.state.meta = { messagePage: 40, turnPage: 12 }
    const pending = c.loadPeerHistory('boris')
    await Bun.sleep(0)
    expect(c.state.cutoff.boris).toBe(123)
    expect(c.state.historyLoaded.boris).toBe(true)
    expect(c.renderPeers).toEqual(['boris'])
    finish()
    await pending
    expect(c.state.historyLoadError.boris).toBe(true)
    expect(c.state.messages.length).toBe(1)
  })
  test('agent-only history with no console messages: older turns and incoming IAP are restored', async () => {
    const urls: string[] = []
    const c = client(async url => {
      urls.push(url)
      return { status: 200, body: { turns: [turn(100)], hasOlder: false } }
    })
    c.state.noOlder.boris = true
    await c.loadOlder()
    expect(urls).toEqual(['/api/turns?peer=boris&limit=200'])
    expect(c.state.turns.boris[0].steps[0].body).toBe('reply 100')
    expect(c.hasOlderHistory('boris')).toBe(false)
    expect(c.state.showAll.boris).toBe(true)
  })

  test('prefetch duplicates do not stop pagination; cursors are independent of SSE rows', async () => {
    const urls: string[] = []
    const c = client(async url => {
      urls.push(url)
      return { status: 200, body: { messages: [{ id: 20, peer: 'boris' }], hasOlder: true } }
    })
    c.state.messages = [{ id: 1, peer: 'boris' }, { id: 20, peer: 'boris' }]
    c.state.msgIds = new Set([1, 20])
    c.state.olderBefore.boris = 30
    c.state.noOlderTurns.boris = true
    await c.loadOlder()
    expect(urls[0]).toContain('before=30')
    expect(c.state.olderBefore.boris).toBe(20)
    expect(c.state.noOlder.boris).toBe(false)
    await c.loadOlder()
    expect(urls[1]).toContain('before=20')
  })

  test('failures remain retryable, and an in-flight peer switch never re-renders the wrong chat', async () => {
    let fail = true
    const c = client(async () => {
      if (fail) throw new Error('offline')
      c.state.selected = 'linus'
      return { status: 200, body: { messages: [], hasOlder: false } }
    })
    c.state.noOlderTurns.boris = true
    await c.loadOlder()
    expect(c.state.historyError.boris).toBe(true)
    expect(c.state.loadingOlder.boris).toBe(false)
    expect(c.state.noOlder.boris).toBeUndefined()
    fail = false
    c.renderPeers.length = 0
    await c.loadOlder()
    expect(c.renderPeers).toEqual([])
    expect(c.state.noOlder.boris).toBe(true)
  })
})

test('gap repair covers 2000 retained turns or stops at denial without committing a prefix',async()=>{
  const source={recoveryRun:1},act={es:source}
  for(const deny of [true,false]){
    const state:any={selected:'boris',turns:{boris:[]},cutoff:{},heads:new Map(),
      meta:{turnPage:12,olderTurnPage:50,olderMessagePage:250}}
    let calls=0,paint=0
    const fetchJson=async(path:string)=>{
      calls++
      const q=new URL(path,'http://localhost').searchParams
      const end=Number(q.get('before')||2001)
      const count=Math.min(end-1,Number(q.get('limit')))
      if(deny&&calls===3)return {status:403}
      return {status:200,body:{turns:Array.from({length:count},(_,i)=>turn(end-count+i)),hasOlder:end-count>1}}
    }
    const read=new Function('state','fetchJson','act','renderLog',
      'const receiptScope="family",allowed=()=>true,gateLocked=()=>false,liveTurn=()=>null,recovered=()=>{};'+
      turnReader+extract('recoverTurns')+';return recoverTurns')(state,fetchJson,act,()=>paint++)
    await read('boris',source,1)
    expect([calls,paint]).toEqual(deny?[3,0]:[41,1])
    expect(state.turns.boris.map((t:any)=>t.startedAt)).toEqual(deny?[]:Array.from({length:2000},(_,i)=>i+1))
  }
})

test('turn catch-up commits all pages or none, retaining disclosures and older cursor', async()=>{
  const prior={key:'boris:1',startedAt:1,collapsed:false}
  const open={detailId:'same',tool:'Read'}
  const pending={key:'boris:3',live:true,startedAt:3,steps:[open]}
  const disclosures=new Map([[open,{s:open,t:pending}]])
  const state:any={turns:{boris:[prior,pending]},meta:{turnPage:12},olderTurnsBefore:{boris:1},olderTurnsBeforeId:{boris:'boris:1'}}
  const steps=[{tool:'Read',detailId:'same'}]
  const fetchJson=async(url:string)=>url.includes('&before=3&beforeId=boris%3A3')?
    {status:200,body:{turns:[turn(1),turn(2)],hasOlder:false}}:
    {status:200,body:{turns:[{...turn(3),steps}],hasOlder:true}}
  const read=new Function('state','fetchJson','disclosures','liveTurn',turnReader+';return loadPeerTurns')(state,fetchJson,disclosures,()=>pending)
  const gap={valid:()=>true,floor:1,stop:'boris:1',pages:[]}
  expect(await read('boris',false,gap)).toBe(true)
  expect(state.turns.boris).toEqual([prior,pending])
  expect(await read('boris',true,gap)).toBe(true)
  expect(state.turns.boris.map((t:any)=>t.key)).toEqual(['boris:1','boris:2','boris:3'])
  expect(state.turns.boris[0]).toBe(prior)
  expect(state.turns.boris[2].live).toBe(false)
  expect(disclosures.get(state.turns.boris[2].steps[0])?.t).toBe(state.turns.boris[2])
  expect(state.olderTurnsBefore.boris).toBe(1)
})

test('overlap: only an exact tool and handle can keep an open body',async()=>{
  const open={tool:'Shell',detailId:'same'}
  const prior={key:'boris:3',startedAt:3,collapsed:false,steps:[open]}
  const pinned={s:open,t:prior}
  const disclosures=new Map([[open,pinned]])
  const state:any={turns:{boris:[prior]},noOlderTurns:{},olderTurnsBefore:{},olderTurnsBeforeId:{},meta:{}}
  const steps=[{tool:'Read',detailId:'same'},{tool:'Shell',detailId:'other'}]
  const fetchJson=async()=>({status:200,body:{turns:[{...turn(3),steps}],hasOlder:false}})
  const dropped:any[]=[]
  const read=new Function('state','fetchJson','disclosures','liveTurn','dropDetail',
    turnReader+';return loadPeerTurns')(
      state,fetchJson,disclosures,()=>null,(d:any)=>dropped.push(d))
  expect(await read('boris',true)).toBe(true)
  expect(dropped).toEqual([pinned])
  expect(pinned.t).toBe(prior)
})

test('turn head matches subscription and changes with sessions or a late completion, not a different peer',async()=>{
  const turns=new TurnStore(join(tmp,'heads'))
  turns.append(turn(20))
  let starts=[10]
  const srv=startConsoleServer({port:0,owner:'arthur',hub:new MessageHub(),turns,
    activity:{subscribe:()=>()=>{}} as any,sessionStarts:()=>starts,send:async()=>({ok:true}),
    env:{IAPEER_ROOT:tmp,IAPEER_TEST_SANDBOX:'1'}})
  const get=(path:string)=>fetch('http://127.0.0.1:'+srv.port+'/api/'+path)
  const head=async()=>((await (await get('turns?peer=boris&scope=sessions&limit=12')).json()) as any).head
  try{
    const first=await head()
    expect(first).toMatch(/^[a-f0-9]{32}$/)
    const stream=await get('activity?peer=boris')
    const reader=stream.body!.getReader()
    let text=''
    while(!text.includes('event: turn-head'))text+=new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    expect(text).toContain('data: '+JSON.stringify({head:first}))
    turns.append({...turn(30),peer:'other',id:'other:30'})
    expect(await head()).toBe(first)
    turns.append(turn(15))
    const second=await head()
    expect(second).not.toBe(first)
    expect(second.slice(0,16)).toBe(first.slice(0,16))
    starts=[18,12]
    expect((await head()).slice(0,16)).not.toBe(second.slice(0,16))
  }finally{srv.stop(true)}
})

test('client script compiles as one realm; speculation is isolated and revocable',async()=>{
  expect(()=>new Function(script)).not.toThrow()
  const now=Date.now(),peers=['current','cold','hot','one','two','three','four','five']
  const state:any={selected:'current',historyLoading:{},historyLoaded:{},historyLoadError:{},
    peers:peers.map((personality,i)=>({personality,last_active_ms:i===1?1:now-i*1000})),
    streamEpoch:1,unread:{five:3},previews:new Map(),meta:{turnPage:12,messagePage:40}}
  const paths:string[]=[]
  const fetchJson=async(path:string)=>{
    paths.push(path)
    return {status:200,body:path.includes('messages')?{messages:[],sessionStarts:[]}:{turns:[]}}
  }
  const api=new Function('state','fetchJson',`
    const window={addEventListener(){}},document={hidden:false,addEventListener(){},createElement(){return {}}};
    const navigator={},receiptScope='family',allowed=()=>true,continuousTab=()=>true,$=()=>window,
      isHumanPeer=()=>false,isSystemPeer=()=>false,peerActivityKey=p=>p.last_active_ms,
      ledgerOrder=()=>[],setTimeout=()=>0;
    ${extract('restoreTurn')}
    ${extract('workBlocks')}
    ${script.slice(script.indexOf('const warmPages='),script.indexOf('const paintedRows ='))}
    return {pumpWarm,forgetWarm,warmPages,rankWarm,hover:()=>{hoverPeer='cold'}};
  `)(state,fetchJson)
  expect(api.rankWarm()[0].peer).toBe('five')
  for(let i=0;i<5;i++)await api.pumpWarm()
  expect(paths.length).toBe(8)
  expect(paths.every(p=>/^\/api\/(messages|turns)\?peer=\w+&scope=sessions&limit=(40|12)$/.test(p))).toBe(true)
  expect(paths.some(p=>p.includes('current'))).toBe(false)
  expect(api.warmPages.size).toBe(4)
  api.hover();await api.pumpWarm()
  expect(api.warmPages.has('cold')).toBe(true)
  expect(api.warmPages.size).toBe(4)
  expect(state.unread.five).toBe(3)
  expect(state.historyLoaded).toEqual({})
  api.forgetWarm()
  const pending=api.pumpWarm()
  const count=paths.length
  api.forgetWarm();await pending
  expect(paths.length).toBe(count)
  expect(api.warmPages.size).toBe(0)
})
