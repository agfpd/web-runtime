import { expect, test } from 'bun:test'
import { agentRows, primaryRuntime, quotaWindows } from '../client/fleet/quotas.mjs'

const agent = (runtime,status='live',activity)=>({runtime,status,activity,agent:true})
test('configured agents are not limited to known live providers; channels are never offered',()=>{
  const agents=[agent('codex','stopped'),agent('claude','asleep'),agent('next','booting'),agent('opencode')]
  const runtimes=[...agents,{...agent('web'),agent:false},{runtime:'voice',status:'live'}]
  expect(agentRows({intelligence:'artificial',runtimes})).toEqual(agents)
  for(const intelligence of ['absent','natural',undefined])expect(agentRows({intelligence,runtimes})).toEqual([])
})

test('activity wins over defaults, idle vetoes stale work and sleeping agents never become current',()=>{
  const peer={default_runtime:'codex',last_active_runtime:'claude'}
  const both=[agent('codex'),agent('claude')]
  expect(primaryRuntime(peer,both)).toBe('claude')
  expect(primaryRuntime(peer,both,'codex')).toBe('codex')
  expect(primaryRuntime(peer,[agent('codex','live','idle'),both[1]],'codex')).toBe('claude')
  expect(primaryRuntime(peer,[...both,agent('opencode','live','working')])).toBe('opencode')
  expect(primaryRuntime(peer,[agent('claude','asleep'),both[0]],'claude')).toBe('codex')
  expect(primaryRuntime(peer,[agent('codex','booting'),agent('claude','stopped')],'claude')).toBeUndefined()
})

test('only live, provider-specific, unique, unexpired windows; zero is real and partial samples stay partial',()=>{
  const t=1700000000
  const a={minutes:300,remaining:0,resetAt:t+1200},b={minutes:10080,remaining:81,resetAt:t+50000}
  const sample=(codex,rt=agent('codex'))=>quotaWindows(rt,{codex,opencode:[a,b]},t*1000)
  for(const rt of [agent('codex','stopped'),agent('codex','asleep'),agent('claude'),agent('opencode')]){
    expect(sample([a,b],rt)).toEqual([null,null])
  }
  expect(sample([b,a])).toEqual([a,b])
  expect(sample([a,a,b])).toEqual([null,b])
  for(const patch of [{remaining:101},{remaining:-1},{remaining:1.2},{remaining:'50'},{resetAt:t},
    {resetAt:t+300*60+2},{resetAt:1.5},{minutes:60}]){
    expect(sample([{...a,...patch},b])).toEqual([null,b])
  }
})
