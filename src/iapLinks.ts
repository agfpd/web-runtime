import type {Database} from 'bun:sqlite'
import {createHash} from 'node:crypto'
import type {StoredInbound,StoredTurn,StoredToolStep} from './history.ts'
import type {ConfirmedInput} from './confirmedInputs.ts'
import type {IapFiles} from './ownerFiles.ts'

// Matching protects a proved link against drift. It must NEVER create a
// link from text, a compact timestamp, a delivery trailer or an inbox path.
function commitment(s:StoredInbound){
  return createHash('sha256').update(JSON.stringify([
    s.from,s.fromRuntime,s.fromIntelligence,s.sentAt,s.topic,s.body,!!s.bodyTruncated,s.attachments??[],
  ])).digest('hex')
}

type Proof={id:number;delivery:string;peer:string;at:number;record:string;files:string}

// Before primary commitments were enabled, match the entire ordered
// action sequence, including an exact accepted send.
// Neither the outbound message nor the other tool bodies go into SQLite.
type Action=Omit<StoredToolStep,'outcome'>&{outcome?:string}
function sequence(steps?:Action[]){
  if(!steps?.some(s=>s.tool==='IAP'&&s.outbound&&s.outcome==='accepted'&&s.label&&s.input))return
  const rows=[]
  for(const s of steps){
    if(!s.at||!Number.isSafeInteger(s.at)||s.at<0||!s.tool||s.ambiguousCall)return
    if(s.outbound&&(typeof s.input!=='string'||s.inputTruncated||s.isError&&s.outcome==='accepted'))return
    rows.push([s.at,s.tool,!!s.outbound,s.label,s.outcome,s.outbound?s.input:undefined])
  }
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

function evidence(t:StoredTurn){
  const tools=t.steps.filter((s):s is StoredToolStep=>s.kind!=='text'&&s.kind!=='inbound')
  const hashes=tools.flatMap(s=>s.sourceHash?[s.sourceHash]:[])
  return {t,hashes,seq:hashes.length?undefined:sequence(tools)}
}

// Only committed projections verified against this native turn are
// supplied here. Work starts when polling discovers activity, possibly
// well after the input. Allow one normal poll at the start, never the end.
function answers(hit:ConfirmedInput){
  let id=0,at=0
  for(const row of hit.speech??[]){
    if(!Number.isSafeInteger(row.id)||row.id<=id||!Number.isSafeInteger(row.at)||row.at<=0||row.at<at)return
    id=row.id;at=row.at
  }
  return hit.speech?.filter(s=>s.at>=hit.at)
}
function covers(t:StoredTurn,speech:ConfirmedInput['speech']){
  return Number.isSafeInteger(t.afterId)&&t.afterId>=0&&Number.isSafeInteger(t.startedAt)&&t.startedAt>0&&
    Number.isSafeInteger(t.endedAt)&&t.endedAt>=t.startedAt&&
    speech?.some(s=>s.id>t.afterId&&s.at>=t.startedAt-500&&s.at<=t.endedAt)
}

// Separate from the Web message log. In particular, no projection row, no
// chat id, no push, no read state, no re-submission on restart. Persist the
// receipt's binding, not a raw prompt or another copy of the message body.
export class IapLinks {
  constructor(private db:Database){
    db.exec(`CREATE TABLE IF NOT EXISTS iap_links(
      id INTEGER PRIMARY KEY AUTOINCREMENT,delivery TEXT UNIQUE NOT NULL,
      peer TEXT NOT NULL,thread TEXT NOT NULL,turn TEXT NOT NULL,item TEXT NOT NULL,
      input TEXT UNIQUE NOT NULL,at INTEGER NOT NULL,record TEXT NOT NULL,files TEXT NOT NULL,
      UNIQUE(peer,thread,turn,item));
      CREATE TABLE IF NOT EXISTS iap_legacy(
      peer TEXT NOT NULL,work TEXT NOT NULL,slot TEXT NOT NULL,input TEXT NOT NULL,seq TEXT,
      PRIMARY KEY(peer,work,slot,input));
      CREATE INDEX IF NOT EXISTS iap_legacy_input ON iap_legacy(input);
      CREATE TABLE IF NOT EXISTS iap_sequences(
      peer TEXT NOT NULL,seq TEXT NOT NULL,work TEXT NOT NULL,thread TEXT NOT NULL,turn TEXT NOT NULL,
      PRIMARY KEY(peer,seq,work,thread,turn));
      CREATE INDEX IF NOT EXISTS iap_work ON iap_sequences(peer,work);
      CREATE INDEX IF NOT EXISTS iap_native_turn ON iap_sequences(peer,thread,turn)`)
  }
  hasInput(key:string){
    return !!this.db.query('SELECT 1 FROM iap_links WHERE input=?').get(key)
  }
  needs(t:StoredTurn){
    if(t.runtime!=='codex')return false
    const missing=(s:StoredInbound,slot:string)=>
      !!(s.inputKey||!s.bodyTruncated)&&!this.get(t.peer,t.id,slot,s)
    return !!(t.inbound&&missing(t.inbound,'cause'))||t.steps.some((s,i)=>s.kind==='inbound'&&missing(s,'h'+i))
  }
  capture(peer:string,hits:ConfirmedInput[],prior:StoredTurn[]){
    const work=prior.filter(t=>t.peer===peer&&t.runtime==='codex').map(evidence)
    const save=this.db.query('INSERT OR IGNORE INTO iap_links(delivery,peer,thread,turn,item,input,at,record,files) VALUES(?,?,?,?,?,?,?,?,?)')
    const same=this.db.query('SELECT 1 FROM iap_links WHERE delivery=? AND peer=? AND thread=? AND turn=? AND item=? AND input=? AND at=? AND record=?')
    const link=this.db.query('INSERT OR IGNORE INTO iap_legacy(peer,work,slot,input,seq) VALUES(?,?,?,?,?)')
    const pair=this.db.query('INSERT OR IGNORE INTO iap_sequences(peer,seq,work,thread,turn) VALUES(?,?,?,?,?)')
    this.db.transaction(()=>{
      for(const hit of hits){
        const digest=commitment(hit.inbound)
        const key=[hit.delivery,peer,hit.thread,hit.turn,hit.item,hit.inputKey,hit.at,digest] as const
        const saved=save.run(...key,JSON.stringify(hit.inbound.attachments??[]))
        if(!saved.changes&&!same.get(...key))continue
        const native=sequence(hit.nativeSteps),speech=answers(hit)
        // Never override a conflicting stronger anchor with speech.
        // Store candidate edges, not the first winner: another scan can
        // supply a conflicting input or another copy of the old slot.
        for(const {t,hashes,seq} of work){
          let anchor:string|null=null
          if(hashes.length){
            if(!hashes.some(h=>hit.anchors.has(h)))continue
          }else{
            if(seq?native!==seq:!covers(t,speech))continue
            anchor=seq??'speech:'+hit.thread+':'+hit.turn
            pair.run(peer,anchor,t.id,hit.thread,hit.turn)
          }
          function consider(s:StoredInbound,slot:string){
            if(s.inputKey!==undefined||s.bodyTruncated||s.at!==undefined&&s.at!==hit.at)return
            if(commitment(s)===digest)link.run(peer,t.id,slot,hit.inputKey,anchor)
          }
          if(t.inbound)consider(t.inbound,'cause')
          t.steps.forEach((s,i)=>{if(s.kind==='inbound')consider(s,'h'+i)})
        }
      }
    })()
  }
  get(peer:string,work:string,slot:string,s:StoredInbound){
    // Legacy links must be one-to-one in both directions. A timestamp
    // can veto a match, never break a tie between identical deliveries.
    const input=s.inputKey??this.db.query<{input:string},[string,string,string]>(
      `SELECT input FROM iap_legacy a JOIN iap_links l USING(peer,input)
       WHERE peer=? AND work=? AND slot=?
       AND (a.seq IS NULL OR (
         (SELECT count(*) FROM iap_sequences p WHERE p.peer=a.peer AND p.seq=a.seq)=1
         AND (SELECT count(*) FROM iap_sequences p WHERE p.peer=a.peer AND p.work=a.work)=1
         AND (SELECT count(*) FROM iap_sequences p WHERE p.peer=a.peer AND p.thread=l.thread AND p.turn=l.turn)=1))
       AND NOT EXISTS (SELECT 1 FROM iap_links b WHERE b.peer=a.peer AND b.thread=l.thread AND b.turn=l.turn AND b.record=l.record AND b.input<>a.input)
       AND NOT EXISTS (SELECT 1 FROM iap_legacy b WHERE b.input=a.input AND b.rowid<>a.rowid)
       AND NOT EXISTS (SELECT 1 FROM iap_legacy b WHERE b.peer=a.peer AND b.work=a.work AND b.slot=a.slot AND b.input<>a.input)`
    ).get(peer,work,slot)?.input
    if(!input)return
    const row=this.db.query<Proof,[string,string]>(
      'SELECT id,delivery,peer,at,record,files FROM iap_links WHERE input=? AND peer=?').get(input,peer)
    if(!row||s.at!==undefined&&s.at!==row.at||row.record!==commitment(s))return
    return {at:row.at,source:this.files(row)}
  }
  private files(row:Proof):IapFiles{
    return {peer:row.peer,id:-row.id,delivery:row.delivery,attachments:JSON.parse(row.files)}
  }
  lookup(id:number){
    if(!Number.isSafeInteger(id)||id>=0)return
    const row=this.db.query<Proof,[number]>('SELECT id,delivery,peer,at,record,files FROM iap_links WHERE id=?').get(-id)
    if(row)return this.files(row)
  }
}
