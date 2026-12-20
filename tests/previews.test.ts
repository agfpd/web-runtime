import {test,expect} from 'bun:test'
import {mkdirSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {HistoryStore} from '../src/history.ts'
import {previewService} from '../src/previews.ts'
import {fields,restricted} from '../src/visibility.ts'
import {recentSessionStarts} from '../src/activity.ts'

test('independent fields, inert scripts, private reads and envelope variants',()=>{
  for(const text of ['Bearer mock-test-1234','Authorization: Basic example','Cookie: test=foo',
    '{"api_key":"secret"}','<iap from="a">text</iap>','%3Csystem%3Eprivate','{"role":"developer"}','-----BEGIN PRIVATE KEY-----']){
    expect(fields(text,'Visible')).toEqual({inputUnavailable:'restricted',output:'Visible'})
    expect(fields('ls /work/iapeer/src',text)).toEqual({input:'ls /work/iapeer/src',outputUnavailable:'restricted'})
  }
  expect(restricted("await eval(load('example'))()")).toBe(false)
  expect(fields('cat .env','unlabelled')).toEqual({inputUnavailable:'restricted',outputUnavailable:'restricted'})
})

test('worker uses same two sessions as scoped open; no proof, private field or out-of-page yields nothing',async()=>{
  const root=mkdtempSync(join(tmpdir(),'web-preview-'))
  try{
    const env={HOME:root,IAPEER_ROOT:root},dir=join(root,'.codex/sessions')
    mkdirSync(dir,{recursive:true})
    const peers=['echo','other','absent'].map(personality=>({personality,intelligence:'artificial',cwd:root+'/'+personality,default_runtime:'codex'}))
    writeFileSync(root+'/peers-profiles.json',JSON.stringify({peers}))
    for(const [i,person] of ['echo','echo','other'].entries()){
      writeFileSync(dir+'/rollout-'+i+'.jsonl',JSON.stringify({type:'session_meta',timestamp:new Date(1000+i*100).toISOString(),payload:{cwd:root+'/'+person}})+'\n')
    }
    const store=new HistoryStore(root+'/messages')
    const batch=previewService(env,store)
    let id=0
    const add=(peer:string,text:string,t=1050,extra={})=>store.append({id:++id,peer,ts:new Date(t).toISOString(),dir:'in',text,...extra})
    add('echo','expired',999)
    add('echo','hello\nworld '+ '🙂'.repeat(180))
    add('other','expired')
    add('absent','no session')
    add('echo','file',1080,{attachments:['x']})
    add('echo','status',1080,{kind:'system'})
    expect(await batch.list()).toEqual([])
    batch.fleet(peers)
    expect(recentSessionStarts('echo',2,env)).toEqual([1100,1000])
    const rows=await batch.list()
    expect(rows.length).toBe(1)
    expect(rows[0]!.text).toBe('hello world '+'🙂'.repeat(148))
    add('echo','Bearer mock-test-1234')
    expect(await batch.list()).toEqual([])
    add('echo','old page')
    for(let i=0;i<40;i++)add('echo','status',1080,{kind:'system'})
    expect(await batch.list()).toEqual([])
  }finally{rmSync(root,{recursive:true,force:true})}
})
