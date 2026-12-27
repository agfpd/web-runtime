// The owner is a registered web identity. Only the local CLI sees this
// identity, native receipt coordinates, the cursor or the host fence.
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CHAT_ID } from './sendReceipts.ts'
import type { ConsoleMessage, SendVerdict } from './server.ts'

export type Submission = Omit<ConsoleMessage,'id'> & { chatId:string }
export type Result = SendVerdict & { mode?:'native'|'iap'; pending?:boolean; at?:number; runtime?:string }
type Fallback = (m:Submission, runtime?:'claude'|'opencode')=>Promise<SendVerdict>
type PageEvent = {threadId:string;turnId:string;itemId:string;at:number;text:string} &
  ({kind:'input';requestId:string}|{kind:'speech';phase:'commentary'|'final_answer'})
type Page = {cursor:string;more:boolean;events:PageEvent[];gaps?:{reason:string}[]}
const validId = (x:unknown) => typeof x==='string' && x.length>0 && x.length<=512
const unknown = {ok:false}

export class DialogCli {
  constructor(private bin:string, private cwd:string, private env:NodeJS.ProcessEnv, private fallback:Fallback) {}
  private run(args:string[],probe=false) {
    return new Promise<{code:number;data:any}>((resolve,reject)=>{
      execFile(this.bin,probe?args:['dialog',...args],{cwd:this.cwd,env:this.env,timeout:probe||args[0]==='status'?5000:60000,
        maxBuffer:8*1024*1024,encoding:'utf8'},(err,stdout,stderr)=>{
        const code=err ? err.code : 0
        if(typeof code!=='number'||err?.killed||err?.signal)return reject(Error('CLI unavailable'))
        if(probe&&stderr)return reject(Error('unexpected probe diagnostics'))
        try{resolve({code,data:JSON.parse(stdout)})}
        catch{reject(Error('no receipt'))}
      })
    })
  }
  private async capabilities(){
    // A wrapper may switch its target without changing inode or timestamp.
    // Do not cache across operations. On .191 an unknown verb can LAUNCH a runtime.
    const {code,data}=await this.run(['submission','--protocol','--binary-only','--dialog'],true)
    if(!code&&data?.version===2&&data.ready===false){
      if(Object.keys(data).length===2)return 'legacy'
      if(data.dialog===1&&Object.keys(data).length===3)return 'v1'
    }
    throw Error('unknown protocol')
  }
  private async receipt(verb:string,peer:string,id:string,args:string[]=[]){
    const {code,data}=await this.run([verb,peer,'--request-id',id,...args])
    if(data?.version!==1||data.peer!==peer||data.requestId!==id)throw Error('wrong receipt')
    return {code,data}
  }
  private outcome({code,data}:{code:number;data:any},status=false):Result{
    if(code===2&&data.state==='not-accepted'&&data.reason!=='unknown-id'&&
        (!status||['prepare-failed','classification-unavailable','dispatch-refused','invalid-input',
          'invalid-input-or-attachment','invalid-ephemeral-target','transition-not-ready','subagent-view',
          'legacy-host-changed'].includes(data.reason)))
      return {ok:false,rejected:true,detail:data.reason==='subagent-view'&&data.runtime==='codex'?
        'subagent-view':'not delivered: dialog declined'}
    if(code!==0||data.runtime!=='codex')return unknown
    if(data.state==='pending'||data.state==='queued')return {ok:false,pending:true}
    if(data.state!=='delivered')return unknown
    if(data.reason==='legacy-host')return {ok:true,mode:'iap',runtime:'codex'}
    return [data.clientUserMessageId,data.threadId,data.turnId,data.itemId].every(validId)&&
      Number.isSafeInteger(data.at)&&data.at>0&&data.at<=8640000000000000
      ? {ok:true,mode:'native',at:data.at} : unknown
  }
  async send(m:Submission):Promise<Result>{
    let dir:string|undefined
    try{
      // There is exactly one mode decision. An exception or an unrecognised
      // response is NEVER an invitation to try the other transport.
      if(await this.capabilities()==='legacy')return {...await this.fallback(m),mode:'iap'}
      dir=mkdtempSync(join(tmpdir(),'web-dialog-'))
      const file=join(dir,'message')
      writeFileSync(file,m.text,{mode:0o600,flag:'wx'})
      const args=['--message-file',file,...(m.attachments??[]).flatMap(a=>['--attachment',a])]
      const receipt=await this.receipt('send',m.peer,m.chatId,args)
      const {data,code}=receipt
      if(code===4&&data.state==='unsupported'){
        if(data.reason==='legacy-runtime'&&['claude','opencode'].includes(data.runtime))
          return {...await this.fallback(m,data.runtime),mode:'iap',runtime:data.runtime}
        if(data.reason==='legacy-host'&&data.runtime==='codex'&&typeof data.hostToken==='string'&&
           /^host:[1-9]\d* [^\r\n\0]{1,100}$/.test(data.hostToken))
          if(await this.capabilities()==='v1')
            return this.outcome(await this.receipt('legacy',m.peer,m.chatId,['--host-token',data.hostToken,...args]))
      }
      return this.outcome(receipt)
    }catch{return unknown}
    finally{if(dir)rmSync(dir,{recursive:true,force:true})}
  }
  async status(peer:string,id:string){
    try{
      if(await this.capabilities()==='v1')return this.outcome(await this.receipt('status',peer,id),true)
    }catch{}
    return unknown as Result
  }
  async events(peer:string,cursor?:string):Promise<Page>{
    if(await this.capabilities()!=='v1')throw Error('dialog unavailable')
    const {code,data}=await this.run(['events',peer,...(cursor?['--cursor',cursor]:[])])
    if(code||data?.version!==1||data.peer!==peer||!validId(data.cursor)||typeof data.more!=='boolean'||
       (data.more&&data.cursor===cursor)||!Array.isArray(data.events)||
       (data.gaps!==undefined&&(!Array.isArray(data.gaps)||data.gaps.some((g:any)=>
         !['lost-rollout-proof','invalid-record','oversize-record'].includes(g?.reason)))))
      throw Error('invalid dialog page')
    for(const e of data.events){
      if(!e||![e.threadId,e.turnId,e.itemId].every(validId)||!Number.isSafeInteger(e.at)||e.at<=0||
         e.at>8640000000000000||typeof e.text!=='string'||
         !(e.kind==='input'&&CHAT_ID.test(e.requestId)||e.kind==='speech'&&e.text&&
            ['commentary','final_answer'].includes(e.phase)))throw Error('invalid dialog event')
    }
    return data
  }
}
