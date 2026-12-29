import {afterEach,beforeEach,expect,test} from 'bun:test'
import {Database} from 'bun:sqlite'
import {randomBytes,randomUUID} from 'node:crypto'
import type {ConfirmedInput} from '../src/confirmedInputs.ts'
import type {StoredInbound,StoredStep,StoredTurn} from '../src/history.ts'
import {IapLinks} from '../src/iapLinks.ts'

const peer='probe',at=1750000000123,sourceHash=randomBytes(48).toString('hex')
const inbound:StoredInbound={from:'sender',fromRuntime:'codex',fromIntelligence:'artificial',
  sentAt:'12:00:00',topic:'private-topic',body:'private-incoming-message',attachments:['/fixture/a','/fixture/b']}
const request={tool:'Shell',at:at+1,label:'Run command',outcome:'finished'} as const
const send={tool:'IAP',at:at+2,outbound:true,label:'sender · codex',outcome:'accepted',input:'private-outgoing-message'} as const
function hit(changes:Partial<ConfirmedInput>={}):ConfirmedInput{
  return {delivery:randomUUID(),thread:randomUUID(),turn:randomUUID(),item:randomUUID(),at,inbound,
    inputKey:randomBytes(32).toString('hex'),anchors:new Set([sourceHash]),...changes}
}
function turn(steps:StoredStep[]=[{...request,sourceHash}],s:StoredInbound=inbound):StoredTurn{
  return {peer,runtime:'codex',id:peer+':1',startedAt:1,endedAt:2,durationMs:1,afterId:23,tokens:null,inbound:s,steps}
}
let db:Database,links:IapLinks
beforeEach(()=>{
  db=new Database(':memory:')
  links=new IapLinks(db)
})
afterEach(()=>db.close())
function restart(){
  const bytes=db.serialize()
  for(const secret of [inbound.body,inbound.topic!,send.input])expect(bytes.includes(secret)).toBe(false)
  db.close()
  db=Database.deserialize(bytes)
  links=new IapLinks(db)
}

test('native input keys separate identical deliveries, survive GC and never authorize a changed projection or peer',()=>{
  const a=hit(),b=hit({thread:a.thread,turn:a.turn})
  const s={...inbound,inputKey:a.inputKey,at},step={...inbound,inputKey:b.inputKey,kind:'inbound' as const}
  const t=turn([step],s),get=(row:StoredInbound=s)=>links.get(peer,t.id,'cause',row)
  expect(links.hasInput(a.inputKey)).toBe(false)
  expect(links.needs(t)).toBe(true)
  expect(get()).toBeUndefined()
  links.capture(peer,[a],[])
  expect(links.hasInput(a.inputKey)).toBe(true)
  expect(links.needs(t)).toBe(true)
  const grant=get()!.source
  expect(grant.id).toBeLessThan(0)
  expect(grant).toMatchObject({peer,delivery:a.delivery,attachments:inbound.attachments})
  links.capture(peer,[b,a,a],[t])
  expect(links.needs(t)).toBe(false)
  restart()
  expect(get()).toEqual({at,source:grant})
  expect(links.lookup(grant.id)).toEqual(grant)
  for(const id of [0,-grant.id,grant.id-0.5,Number.NaN])expect(links.lookup(id)).toBeUndefined()
  expect(links.get(peer,t.id,'h0',step)?.source.delivery).toBe(b.delivery)
  expect(links.get('other',t.id,'cause',s)).toBeUndefined()
  expect(links.needs({...t,peer:'other'})).toBe(true)
  expect(get(inbound)).toBeUndefined()
  for(const change of [{at:at+1},{from:'another'},{fromRuntime:'other'},{fromIntelligence:undefined},
    {topic:undefined},{sentAt:'12:00:01'},{body:'other'},{bodyTruncated:true},{attachments:[...s.attachments!].reverse()}])
    expect(get({...s,...change})).toBeUndefined()
})

test('legacy cause and mid-turn slots require exact tool commitment and the whole message, including file order',()=>{
  const step={...inbound,kind:'inbound' as const,at:at+5,attachments:[...inbound.attachments!].reverse()}
  const t=turn([{...request,sourceHash},step]),a=hit(),b=hit({thread:a.thread,turn:a.turn,inbound:step,at:step.at})
  const cause=()=>links.get(peer,t.id,'cause',inbound)
  expect(links.needs(t)).toBe(true)
  expect(links.needs(turn([]))).toBe(true)
  expect(links.needs({...t,runtime:'claude'})).toBe(false)
  links.capture(peer,[a],[{...t,runtime:'claude'},{...t,peer:'other'},turn([]),
    turn([{...request,sourceHash:sourceHash.slice(0,32)}]),turn(t.steps,{...inbound,at:at+1})])
  expect(cause()).toBeUndefined()
  links.capture(peer,[a],[t])
  expect(cause()?.source.delivery).toBe(a.delivery)
  expect(links.get(peer,t.id,'h1',step)).toBeUndefined()
  expect(links.needs(t)).toBe(true)
  links.capture(peer,[a,b],[t])
  restart()
  expect(links.needs(t)).toBe(false)
  expect(cause()?.source.delivery).toBe(a.delivery)
  expect(links.get(peer,t.id,'h1',step)?.source.delivery).toBe(b.delivery)
  expect(links.get(peer,t.id,'h1',{...step,at:at+6})).toBeUndefined()
  expect(links.get(peer,t.id,'h0',step)).toBeUndefined()
  expect(links.get('other',t.id,'h1',step)).toBeUndefined()
})

test('a conflicting replay cannot attach a different legacy work row to a previously saved native input',()=>{
  const t=turn(),a=hit()
  links.capture(peer,[a],[])
  links.capture(peer,[{...a,delivery:randomUUID()},{...a,item:randomUUID()},{...a,at:at+1}],[t])
  expect(links.get(peer,t.id,'cause',inbound)).toBeUndefined()
  links.capture(peer,[a],[t])
  expect(links.get(peer,t.id,'cause',inbound)?.source.delivery).toBe(a.delivery)
})

test('neither multiple identical slots nor multiple deliveries can be disambiguated by time or scan order',()=>{
  const a=hit(),t=turn()
  const first=()=>links.get(peer,t.id,'cause',inbound)
  links.capture(peer,[a],[t,{...t,id:'another-work'}])
  expect(first()).toBeUndefined()
  expect(links.get(peer,'another-work','cause',inbound)).toBeUndefined()
  const hash=randomBytes(48).toString('hex')
  const b=hit({anchors:new Set([hash])}),other=turn([{...request,sourceHash:hash}])
  other.id='other'
  const c=hit({thread:b.thread,turn:b.turn,at:at+1,anchors:new Set(b.anchors)})
  links.capture(peer,[b],[other])
  expect(links.get(peer,other.id,'cause',inbound)?.source.delivery).toBe(b.delivery)
  links.capture(peer,[c],[other])
  restart()
  links.capture(peer,[b],[other])
  expect(links.get(peer,other.id,'cause',{...inbound,at})).toBeUndefined()
  expect(links.get(peer,other.id,'cause',{...inbound,inputKey:b.inputKey})?.source.delivery).toBe(b.delivery)
})

test('without tool hashes, the complete action sequence with an accepted IAP send is required',()=>{
  const t=turn([request,{kind:'text',text:'aside'},send]),a=hit({nativeSteps:[request,send]})
  const get=()=>links.get(peer,t.id,'cause',inbound)
  expect(links.needs(t)).toBe(true)
  for(const change of [{outcome:'queued' as const},{outbound:undefined},{at:undefined},{input:undefined},
    {label:undefined},{inputTruncated:true},{ambiguousCall:true as const},{isError:true}]){
    const partial=turn([request,{...send,...change}])
    expect(links.needs(partial)).toBe(true)
    links.capture(peer,[a],[partial])
  }
  links.capture(peer,[a],[turn([{...request,sourceHash:'different'},send])])
  for(const nativeSteps of [[send],[send,request],[request,request,send],[{...request,tool:'Patch'},send],
    ...[{input:'different'},{label:'another · codex'},{at:at+3},{outcome:'pending'},{outbound:false}].map(change=>[request,{...send,...change}])])
    links.capture(peer,[{...a,nativeSteps}],[t])
  expect(get()).toBeUndefined()
  links.capture(peer,[a,a],[t])
  restart()
  expect(get()?.source.delivery).toBe(a.delivery)
  expect(links.needs(t)).toBe(false)
  // An identical sequence from another native turn invalidates the
  // assignment even when its own inbound happens to have another body.
  links.capture(peer,[hit({nativeSteps:a.nativeSteps,inbound:{...inbound,body:'another'}})],[t])
  expect(get()).toBeUndefined()
})

// A restored work id reflects discovery, NOT the instant of the input.
function work(start=at+60_000){
  return {...turn([]),id:peer+':'+start,startedAt:start,endedAt:start+4000,durationMs:4000}
}

test('verified native speech can anchor an old unindexed work, even if activity started before discovery',()=>{
  const t=work(),a=hit({anchors:new Set()})
  const earlier=work(t.startedAt-6000),later={...work(t.endedAt+1),afterId:24}
  const get=(w=t)=>links.get(peer,w.id,'cause',inbound)
  expect(links.needs(t)).toBe(true)
  links.capture(peer,[a],[earlier,t,later])
  expect(get()).toBeUndefined()
  // An earlier commentary was already in history; the reply followed
  // afterId and is within one poll of the observed work start.
  a.speech=[{id:23,at:t.startedAt-1000},{id:24,at:t.startedAt-450}]
  links.capture(peer,[a],[earlier,t,later])
  restart()
  expect(get()?.source.delivery).toBe(a.delivery)
  expect(links.needs(t)).toBe(false)
  expect(get(earlier)).toBeUndefined()
  expect(get(later)).toBeUndefined()
  expect(links.get('other',t.id,'cause',inbound)).toBeUndefined()
})

test('speech cannot transfer to a neighbouring work by timestamp, id or a conflicting tool anchor',()=>{
  const t=work(at),a=hit(),reply={id:24,at:at+1500}
  for(const speech of [[],[{...reply,id:t.afterId}],[{...reply,id:24.5}],[{...reply,at:at-1}],
    [{...reply,at:t.endedAt+1}],[reply,reply],[reply,{id:25,at:at+1000}],[reply,{id:23,at:at+2000}]]){
    links.capture(peer,[{...a,speech}],[t])
  }
  const expired=work(reply.at+501)
  links.capture(peer,[{...a,speech:[reply]}],[expired,{...t,peer:'other'},{...t,afterId:25},
    {...t,steps:[{...request,sourceHash:'foreign'}]},{...t,steps:[send]}])
  expect(links.get(peer,t.id,'cause',inbound)).toBeUndefined()
  expect(links.get(peer,expired.id,'cause',inbound)).toBeUndefined()
})

test('one speech turn cannot authorize two overlapping work rows, even across separate scans',()=>{
  const t=work(),other={...work(t.startedAt+100),inbound:{...inbound,body:'other'}}
  const a=hit({speech:[{id:24,at:t.endedAt}]})
  links.capture(peer,[a],[t])
  expect(links.get(peer,t.id,'cause',inbound)?.source.delivery).toBe(a.delivery)
  links.capture(peer,[a],[other])
  restart()
  expect(links.get(peer,t.id,'cause',inbound)).toBeUndefined()
  expect(links.get(peer,other.id,'cause',other.inbound)).toBeUndefined()
})

test('different native turns projected into one old work range are ambiguous despite different bodies',()=>{
  const t=work()
  links.capture(peer,[hit({speech:[{id:24,at:t.startedAt}]}),
    hit({speech:[{id:25,at:t.endedAt}],inbound:{...inbound,body:'other'}})],[t])
  expect(links.get(peer,t.id,'cause',inbound)).toBeUndefined()
})
