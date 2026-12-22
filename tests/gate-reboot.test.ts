import {test, expect} from 'bun:test'
import {mkdtempSync, realpathSync, readFileSync, writeFileSync, lstatSync, rmSync, chmodSync, readdirSync, renameSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {startGatePush} from '../src/gatePush.ts'
import {MessageHub} from '../src/server.ts'

async function fixture(run: (path:string, deadPid:number)=>Promise<void>) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'gp-')))
  const path=join(dir,'s')
  try {
    chmodSync(dir,0o700)
    const child=Bun.spawn([process.execPath,'-e',`
      import {startGatePush} from './src/gatePush.ts'
      await startGatePush(process.argv[1], {})
      process.kill(process.pid,'SIGKILL')
    `,path],{cwd:join(import.meta.dir,'..')})
    await child.exited
    expect(child.signalCode).toBe('SIGKILL')
    await run(path,child.pid)
  } finally {rmSync(dir,{recursive:true,force:true})}
}

const read=(p:string)=>JSON.parse(readFileSync(p+'.owner','utf8'))
const save=(p:string,data:object)=>writeFileSync(p+'.owner',JSON.stringify(data))
async function recover(p:string) {
  const stop=await startGatePush(p,new MessageHub())
  try {
    expect(read(p).dev).toBe(lstatSync(p).dev)
    const r=await fetch('http://localhost/api/gate-push/events',{unix:p,signal:AbortSignal.timeout(2000)})
    const rd=r.body!.getReader()
    expect(new TextDecoder().decode((await rd.read()).value)).toBe(': ready\n\n')
    await rd.cancel()
  } finally {stop?.()}
  expect(readdirSync(dirname(p))).toEqual([])
}

test('Gate reboot: recover after SIGKILL and device renumbering',()=>fixture(async p=>{
  const old=read(p)
  save(p,{...old,dev:old.dev+4})
  await recover(p)
}))

test('Gate reboot: a second dead socket cannot replace the pinned socket',()=>fixture(async p=>{
  await fixture(async other=>{
    const old=read(p)
    renameSync(p,p+'.saved')
    renameSync(other,p)
    save(p,{...old,dev:old.dev+4,ino:lstatSync(p).ino})
    await preserved(p)
  })
}))

test('Gate reboot: recheck marker after asynchronous probe',()=>fixture(async p=>{
  const old=read(p)
  const pending=startGatePush(p,new MessageHub())
  save(p,{...old,pid:process.pid})
  await expect(pending).rejects.toThrow()
  expect(read(p).pid).toBe(process.pid)
  expect(lstatSync(p).ino).toBe(old.ino)
}))

async function preserved(p:string) {
  const snapshot=()=>[lstatSync(p).ino,lstatSync(p+'.owner').ino,read(p),readdirSync(dirname(p)).sort()]
  const before=snapshot()
  await expect(startGatePush(p,new MessageHub())).rejects.toThrow()
  expect(snapshot()).toEqual(before)
}

test('Gate reboot: no fallback for foreign, missing or unsafe ownership evidence',()=>fixture(async p=>{
  const old=read(p)
  const changed={...old,dev:old.dev+4}
  const pin=p+'.owner.'+old.witness
  save(p,{...changed,pid:process.pid})
  await preserved(p)
  save(p,{...changed,ino:old.ino+1})
  await preserved(p)
  save(p,changed)
  chmodSync(p+'.owner',0o644)
  await preserved(p)
  chmodSync(p+'.owner',0o600)
  chmodSync(p,0o644)
  await preserved(p)
  chmodSync(p,0o600)
  renameSync(pin,p+'.other')
  await preserved(p)
  writeFileSync(pin,'unrelated')
  await preserved(p)
  expect(readFileSync(pin,'utf8')).toBe('unrelated')
  rmSync(pin)
  rmSync(p+'.other')
  // Legacy .58: same inode alone is insufficient across devices.
  save(p,{pid:old.pid,ino:old.ino,dev:changed.dev})
  await preserved(p)
  save(p,{pid:old.pid,ino:old.ino,dev:old.dev})
  await recover(p)
}))

test('Gate reboot: active listener wins even with a dead PID and renumbered device',()=>fixture(async (stale,pid)=>{
  const p=join(dirname(stale),'live')
  const stop=await startGatePush(p,new MessageHub())
  try {
    const active=read(p)
    save(p,{...active,pid,dev:active.dev+4})
    await preserved(p)
    const r=await fetch('http://localhost/api/gate-push/events',{unix:p,signal:AbortSignal.timeout(2000)})
    expect(r.status).toBe(200)
    await r.body!.cancel()
    save(p,active)
  } finally {stop?.()}
}))
