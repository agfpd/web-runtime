// Native dialog is independent of activity subscriptions and of the turn cache.
// Only the supervisor projects transcript items; the Web ledger maps their
// identities to *ordinary* history ids. Never identify a message by its text.
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, statSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { NAME_RE } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'
import { historyFilePath, type HistoryStore } from './history.ts'
import { SendReceipts } from './sendReceipts.ts'
import { IapRecovery } from './iapRecovery.ts'
import { OutputFiles } from './outputFiles.ts'
import type { ConsoleMessage, MessageHub } from './server.ts'
import type { DialogCli, Result, Submission } from './dialogCli.ts'

const hash=(fields:unknown)=>createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const citation=':codex-file-citation{'
type Speech=Extract<Awaited<ReturnType<DialogCli['events']>>['events'][number],{kind:'speech'}>
type Replay={keys:Map<string,number>;cursor?:string}
type Interval={epoch:string;peer:string;identity:string;threadId:string;cwd:string}

function bindings(peer:string,index:string){
  const ledger=JSON.parse(readFileSync(index,'utf8'))
  if(ledger?.version!==1||ledger.identity!=='codex-'+peer||!Array.isArray(ledger.intervals))throw Error()
  return ledger.intervals as Interval[]
}

// A thread may resume under another hosting. The CLI proves the speech;
// never guess a file root from the latest hosting or a different thread.
function threadCwd(intervals:Interval[],peer:string,thread:string){
  let cwd:string|undefined
  for(const b of intervals){
    if(b?.threadId!==thread)continue
    if(b.peer!==peer||b.identity!=='codex-'+peer||typeof b.cwd!=='string'||!isAbsolute(b.cwd)||
       b.cwd.includes('\0')||cwd&&cwd!==b.cwd)return
    cwd=b.cwd
  }
  return cwd
}

type Runtime = {
  env: NodeJS.ProcessEnv; hub: MessageHub; store: HistoryStore
  cli: Pick<DialogCli,'send'|'status'|'events'>
  peers:()=>string[]; delivered:(peer:string,runtime:string|undefined,id:number)=>void
  log:(event:string,fields:Record<string,unknown>)=>void
}

export class DialogBridge {
  readonly receipts: SendReceipts
  readonly outputs: OutputFiles
  readonly iap:IapRecovery
  private db: Database
  private replay=new Map<string,Replay>()
  private recovering=false
  private since=Date.now()
  private timer?:ReturnType<typeof setInterval>
  private stopped=false
  private reading=new Set<string>()
  private marks=new Map<string,string>()
  private retry=new Map<string,number>()
  private checks=new Map<string,Promise<void>>()
  private latest=new Map<string,string>()
  private due=new Map<string,{peer:string;at:number;attempt:number}>()
  constructor(private cfg:Runtime){
    this.receipts=new SendReceipts(cfg.env)
    const dir=dirname(historyFilePath(cfg.env))
    mkdirSync(dir,{recursive:true,mode:0o700})
    const path=join(dir,'dialog.sqlite')
    this.db=new Database(path,{create:true})
    chmodSync(path,0o600)
    this.db.exec('PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;'+
      'CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY, peer TEXT NOT NULL, body TEXT NOT NULL);'+
      'CREATE TABLE IF NOT EXISTS projection(k TEXT PRIMARY KEY, msg INTEGER NOT NULL, prepared TEXT);'+
      'CREATE INDEX IF NOT EXISTS projection_msg ON projection(msg);'+
      'CREATE TABLE IF NOT EXISTS cursors(peer TEXT PRIMARY KEY, cursor TEXT NOT NULL);')
    // A process can stop after JSONL append and before the SQLite commit.
    // Verify the reserved row, not just its number (a rollback may reuse ids).
    for(const row of this.db.query<{k:string;msg:number;prepared:string},[]>('SELECT * FROM projection WHERE prepared IS NOT NULL').all()){
      const m=cfg.store.get(row.msg)
      if(m&&hash(m)===row.prepared)this.db.run('UPDATE projection SET prepared=NULL WHERE k=?', [row.k])
      else this.db.run('DELETE FROM projection WHERE k=?',[row.k])
    }
    this.outputs=new OutputFiles(this.db,cfg.env)
    this.iap=new IapRecovery(this.db,cfg.env,(peer,thread,turn,item,at,text)=>{
      const key=hash(['in',peer,'codex',thread,turn,item])
      const row=this.db.query<{msg:number},[string]>(
        'SELECT msg FROM projection p WHERE k=? AND prepared IS NULL AND NOT EXISTS (SELECT 1 FROM projection q WHERE q.msg=p.msg AND q.k<>p.k)'
      ).get(key)
      const m=row&&cfg.store.get(row.msg)
      if(m?.dir==='in'&&m.runtime==='codex'&&!m.kind&&m.peer===peer&&m.text===text&&Date.parse(m.ts)===at)return m.id
    })
    // Pre-citation history does not record a phase. Only retained, committed
    // native projections need proof; a reused message number is ambiguous.
    for(const {k,msg} of this.db.query<{k:string;msg:number},[number,number]>(
      'SELECT k,msg FROM projection WHERE prepared IS NULL AND msg<=? GROUP BY msg HAVING count(*)=1 ORDER BY msg DESC LIMIT ?'
    ).iterate(cfg.store.lastId,cfg.store.size())){
      const m=cfg.store.get(msg)
      if(!m||m.dir!=='in'||m.runtime!=='codex'||m.intelligence!=='artificial'||m.kind||m.sentAt||
         m.attachments||m.topic||m.chatId||!m.text.includes(citation)||this.outputs.known(m))continue
      let pending=this.replay.get(m.peer)
      if(!pending)this.replay.set(m.peer,pending={keys:new Map()})
      pending.keys.set(k,msg)
    }
    for(const {id,peer,body} of this.db.query<{id:string;peer:string;body:string},[]>('SELECT * FROM pending').all()){
      const existing=this.row(hash(['out',peer,id]))
      if(existing)this.finish(peer,id,existing)
      else if(Date.parse(JSON.parse(body).ts)>=this.since-86400000)
        this.due.set(id,{peer,at:this.since,attempt:0})
    }
  }
  private row(key:string){
    const row=this.db.query<{msg:number;prepared:string|null},[string]>('SELECT msg,prepared FROM projection WHERE k=?').get(key)
    if(row?.prepared){
      const m=this.cfg.store.get(row.msg)
      if(!m||hash(m)!==row.prepared)return
      this.db.run('UPDATE projection SET prepared=NULL WHERE k=?',[key])
    }
    return row?.msg
  }
  pendingOutput(m:ConsoleMessage){
    const pending=this.replay.get(m.peer)
    if(!pending||!m.text.includes(citation)||this.cfg.store.get(m.id)!==m)return false
    for(const id of pending.keys.values())if(id===m.id)return !this.outputs.known(m)
    return false
  }
  private record(key:string,m:Omit<ConsoleMessage,'id'>,notify=false,prepare?:(msg:ConsoleMessage)=>void){
    const existing=this.row(key)
    if(existing)return existing
    const result=this.cfg.hub.record(m,{notify,prepare:msg=>{
      this.db.run('INSERT OR REPLACE INTO projection VALUES(?,?,?)',[key,msg.id,hash(msg)])
      prepare?.(msg)
    }})
    this.db.run('UPDATE projection SET prepared=NULL WHERE k=?',[key])
    return result.id
  }
  private finish(peer:string,id:string,msg?:number){
    this.receipts.finish(id,peer,msg?'delivered':'rejected',msg)
    this.db.run('DELETE FROM pending WHERE peer=? AND id=?',[peer,id])
    this.due.delete(id)
  }
  private pending(peer:string,id:string){
    return this.db.query<{body:string},[string,string]>('SELECT body FROM pending WHERE peer=? AND id=?').get(peer,id)
  }
  private settle(peer:string,id:string,result:Result){
    if(this.stopped)return
    const pending=this.pending(peer,id)
    if(!pending)return
    if(result.ok&&result.mode){
      // The model's input may contain private recipient-side attachment paths.
      // Project only the original, locally admitted owner message.
      const at=result.at
      const msg=this.record(hash(['out',peer,id]),{...JSON.parse(pending.body),mode:result.mode,
        ...(result.mode==='native'&&at?{ts:new Date(at).toISOString()}:{})})
      this.finish(peer,id,msg)
      // Recovery can finish long after another submission or a process
      // restart. It repairs the ledger, not the current control target.
      if(this.latest.get(peer)===id)
        this.cfg.delivered(peer,result.mode==='native'?'codex':result.runtime,msg)
    }else if(result.rejected)this.finish(peer,id)
  }
  async submit(m:Submission):Promise<Result & {recorded?:ConsoleMessage}>{
    try{
      this.db.run('INSERT INTO pending VALUES(?,?,?)',[m.chatId,m.peer,JSON.stringify(m)])
      this.latest.set(m.peer,m.chatId)
      this.due.set(m.chatId,{peer:m.peer,at:Date.now()+3000,attempt:0})
      const result=await this.cfg.cli.send(m)
      this.settle(m.peer,m.chatId,result)
      if(result.pending)await this.check(m.peer,m.chatId)
      const row=this.receipts.lookup(m.chatId,m.peer)
      if(row?.status==='delivered'&&row.messageId){
        const recorded=this.cfg.store.get(row.messageId)
        if(recorded)return {ok:true,recorded}
      }
      if(row?.status==='rejected')return {ok:false,rejected:true,detail:result.detail}
    }catch{this.cfg.log('dialog.unconfirmed',{peer:m.peer})}
    return {ok:false}
  }
  async check(peer:string,id:string){
    if(!this.pending(peer,id))return
    const running=this.checks.get(id)
    if(running)return running
    const check=this.cfg.cli.status(peer,id).then(r=>this.settle(peer,id,r)).finally(()=>this.checks.delete(id))
    this.checks.set(id,check)
    return check
  }
  private speech(peer:string,intervals:Interval[],e:Speech,live:boolean){
    const key=hash(['in',peer,'codex',e.threadId,e.turnId,e.itemId])
    const ts=new Date(e.at).toISOString()
    const capture=e.phase==='final_answer'&&e.text.includes(citation)
      ? (m:ConsoleMessage)=>this.outputs.capture(key,m,threadCwd(intervals,peer,e.threadId))
      : undefined
    const pending=this.replay.get(peer)
    const id=pending?.keys.get(key)
    if(pending&&id!==undefined){
      const m=this.cfg.store.get(id)
      if(m&&m.peer===peer&&m.ts===ts&&m.text===e.text&&!this.outputs.known(m))capture?.(m)
      pending.keys.delete(key)
      if(!pending.keys.size)this.replay.delete(peer)
    }
    if(live)this.record(key,{dir:'in',peer,runtime:'codex',intelligence:'artificial',ts,text:e.text},
      e.at>=this.since,capture)
  }
  private async drain(peer:string,index:string){
    // A retired peer can be re-registered under its old name. A new
    // first epoch is a different journal, NOT a valid continuation.
    const intervals=bindings(peer,index)
    const first=intervals[0]?.epoch
    if(!first){this.replay.delete(peer);return}
    const scope=hash([peer,first])
    let cursor=this.db.query<{cursor:string},[string]>('SELECT cursor FROM cursors WHERE peer=?').get(scope)?.cursor
    const fromStart=!cursor
    for(;;){
      const page=await this.cfg.cli.events(peer,cursor)
      if(this.stopped)return
      if(page.gaps?.length)this.cfg.log('dialog.history-gap',{peer,count:page.gaps.length})
      for(const e of page.events){
        if(e.kind==='input'){
          // Item membership alone is not acceptance (e.g. an ambiguous
          // dispatch). Only an authoritative receipt may promote a row.
          if(this.pending(peer,e.requestId)){
            await this.check(peer,e.requestId)
            if(this.stopped)return
          }
          continue
        }
        if(e.kind==='speech')this.speech(peer,intervals,e,true)
      }
      this.db.run('INSERT OR REPLACE INTO cursors VALUES(?,?)',[scope,page.cursor])
      if(!page.more){
        if(fromStart)this.replay.delete(peer)
        return
      }
      cursor=page.cursor
    }
  }
  // One extra page per poll, independently of delivery. Never advance its
  // cursor, record, reconcile an input or notify from the archival scan.
  private async recover(dir:string,peers:Set<string>){
    if(this.recovering||this.stopped)return
    for(const [peer,pending] of this.replay){
      if(!peers.has(peer)||!NAME_RE.test(peer)){this.replay.delete(peer);continue}
      if(!this.marks.has(peer)||this.reading.has(peer))continue
      this.recovering=true
      try{
        const intervals=bindings(peer,join(dir,'codex-'+peer,'bindings.json'))
        const page=await this.cfg.cli.events(peer,pending.cursor)
        if(this.stopped||this.replay.get(peer)!==pending)return
        for(const e of page.events)if(e.kind==='speech'&&e.text.includes(citation))this.speech(peer,intervals,e,false)
        this.replay.delete(peer)
        if(page.more&&pending.keys.size){
          pending.cursor=page.cursor
          this.replay.set(peer,pending)
        }
      }catch{
        this.replay.delete(peer)
        this.cfg.log('dialog.output-proof-unavailable',{peer})
      }finally{this.recovering=false}
      return
    }
  }
  // observedTo, epoch and close are atomically published in bindings.json.
  // A change during a drain leaves a different mark for the next tick.
  async scan(){
    if(this.stopped)return
    const dir=join(resolveIapeerRoot(this.cfg.env),'state','supervisor','dialog')
    const jobs:Promise<void>[]=[]
    // Bounded recovery even without an open browser. A CLI may have
    // died before its receipt, or while the item was not yet classifiable.
    // After that the ordinary status endpoint and future input proof remain.
    for(const [id,next] of this.due){
      if(this.checks.size>=2)break
      if(next.at>Date.now()||this.checks.has(id))continue
      const delay=[5000,30000,120000,300000][next.attempt++]
      if(delay)next.at=Date.now()+delay
      else this.due.delete(id)
      jobs.push(this.check(next.peer,id))
    }
    const peers=new Set(this.cfg.peers())
    for(const peer of peers){
      if(!NAME_RE.test(peer)||this.reading.has(peer)||(this.retry.get(peer)??0)>Date.now())continue
      let st
      const index=join(dir,'codex-'+peer,'bindings.json')
      try{st=statSync(index)}catch{this.marks.delete(peer);this.replay.delete(peer);continue}
      if(!st.isFile()||st.size>4*1024*1024){this.replay.delete(peer);continue}
      const mark=[st.dev,st.ino,st.size,st.mtimeMs].join(':')
      if(mark===this.marks.get(peer))continue
      this.reading.add(peer)
      jobs.push(this.drain(peer,index).then(()=>{
        this.marks.set(peer,mark)
        this.retry.delete(peer)
      }).catch(()=>{
        if(!this.retry.has(peer))this.cfg.log('dialog.catchup-pending',{peer})
        this.retry.set(peer,Date.now()+3000)
      }).finally(()=>this.reading.delete(peer)))
    }
    await Promise.all(jobs)
    await this.recover(dir,peers)
  }
  start(){
    const poll=()=>void this.scan().catch(()=>this.cfg.log('dialog.registry-unavailable',{}))
    poll()
    this.timer=setInterval(poll,500)
  }
  stop(){
    if(this.stopped)return
    this.stopped=true
    clearInterval(this.timer)
    this.iap.stop()
    this.db.close()
  }
}
