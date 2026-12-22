import {expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'

const html=readFileSync(new URL('../src/client.html',import.meta.url),'utf8')
const policy=html.slice(html.indexOf('function continuousTab()'),html.indexOf('function gateLocked()'))
const code=policy+html.slice(html.indexOf('const retries=new Map();'),html.indexOf('async function loadSnapshot()'))

test('read retries coalesce, pause behind Gate, cap delays, forget recovered sources',()=>{
  const timers=new Map<number,()=>void>()
  let locked=true, count=0
  const delays:number[]=[]
  const {retryRead,recovered}=new Function('setTimeout','clearTimeout','document','gateLocked',
    code+';return {retryRead,recovered}')(
    (fn:()=>void,ms:number)=>{timers.set(delays.push(ms),fn);return delays.length},
    (id:number)=>timers.delete(id),{hidden:false},()=>locked)
  function tick(){
    expect(timers.size).toBe(1)
    const [id,fn]=[...timers][0]!
    timers.delete(id);fn()
  }
  function fail(){count++;retryRead('events',fail)}
  retryRead('events',()=>{throw Error('obsolete')})
  retryRead('events',fail)
  tick()
  expect(count).toBe(0)
  locked=false
  for(let i=0;i<5;i++)tick()
  expect(count).toBe(5)
  recovered('events')
  expect(timers.size).toBe(0)
  retryRead('events',fail)
  expect(delays).toEqual([1500,3000,6000,12000,15000,15000,15000,1500])
})

test('hidden reads require a live matching family and opt-in; local and legacy pause',()=>{
  const gate:any={gateReady:true,gateContinuity:true,gateVerifiedFamily:'a'}
  const state={meta:{sessionFamily:'a'}}
  const browser={onLine:true}
  let locked=false
  const paused=new Function('window','document','state','navigator','gateLocked','receiptScope','full',
    policy+';return pausedTab')(
      gate,{hidden:true},state,browser,()=>locked,'a',false)
  expect(paused()).toBe(false)
  locked=true;expect(paused()).toBe(true);locked=false
  gate.gateVerifiedFamily='b';expect(paused()).toBe(true);gate.gateVerifiedFamily='a'
  gate.gateContinuity=false;expect(paused()).toBe(true);gate.gateContinuity=true
  browser.onLine=false;expect(paused()).toBe(true)
})
