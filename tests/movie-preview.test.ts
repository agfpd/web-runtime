import {expect,test} from 'bun:test'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {movieDecoder,movieFormat} from '../src/moviePreview.ts'
import {ownerFiles} from '../src/ownerFiles.ts'
import {saveUpload} from '../src/uploads.ts'
import type {ConsoleMessage} from '../src/server.ts'

test('posters require matching container and extension, decoder cannot be a relative command',()=>{
  const magic=Buffer.from('\x00\x00\x00 ftypqt  ','latin1')
  expect(movieFormat('clip.MOV',magic)).toBe('mov')
  expect(movieFormat('clip.webm',magic)).toBeUndefined()
  expect(movieFormat('clip.m4v',Buffer.from('not video'))).toBeUndefined()
  expect(movieFormat('clip.webm',Buffer.from('1a45dfa3','hex'))).toBe('matroska')
  for(const bin of ['ffmpeg','./ffmpeg','0'])expect(movieDecoder({WEB_RUNTIME_FFMPEG:bin})).toBeUndefined()
})

const bin=movieDecoder({})
// Older optional installations have no fd: input or reset_sar. Skip this
// integration case there, but always test routing and grants.
const supported=bin&&/ffmpeg version (?:[89]|[1-9]\d+)/.test(execFileSync(bin,['-version'],{encoding:'utf8'}))
test.skipIf(!supported)('anonymous video snapshot: end moov, orientation, both grants, no raw fallback',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'poster-')))
  const env:NodeJS.ProcessEnv={IAPEER_ROOT:root}
  try{
    const render=(args:string[])=>execFileSync(bin!,['-loglevel','error',...args],{cwd:root})
    render(['-f','lavfi','-i','color=c=blue:size=320x180','-frames:v','2','-c:v','mpeg4','base.mp4'])
    render(['-display_rotation','90','-i','base.mp4','-metadata','comment=must-not-escape','-c','copy','sample.mp4'])
    const bytes=readFileSync(join(root,'sample.mp4'))
    expect(bytes.indexOf('moov')).toBeGreaterThan(bytes.indexOf('mdat'))
    const dir=join(root,'state/iapeer/attachments/sample',createHash('sha256').update(bytes).digest('hex'))
    mkdirSync(dir,{recursive:true})
    const file=join(dir,'clip.mp4')
    writeFileSync(file,bytes)
    const saved=await saveUpload(new File([new Uint8Array(bytes)],'sent.mp4'),env)
    const msg:ConsoleMessage={id:1,dir:'in',attachments:[file],peer:'echo',text:'',ts:new Date().toISOString()}
    const sent:ConsoleMessage={...msg,id:2,dir:'out',attachments:[saved.path],attachmentHashes:[saved.sha256!]}
    const manager=ownerFiles('sample',env,id=>id===1?msg:sent)
    const get=(m:ConsoleMessage,q='?preview=1',token?:string)=>{
      const record=manager.project(m)
      if(!('files' in record))throw Error('missing grant')
      const url=new URL('http://localhost/api/owner-file/echo/'+m.id+'/0/'+(token??record.files[0].token)+q)
      return manager.download(new Request(url,{headers:{'X-Iapeer-Peer':'echo'}}),url)
    }
    for(const m of [msg,sent]){
      for(const [q,size] of [['?preview=1',[360,640]],['?thumb=1',[288,512]]] as const){
        const res=await get(m,q)
        expect(res.status).toBe(200)
        expect(res.headers.get('X-Photo-Preview')).toBe('png')
        const image=Buffer.from(await res.arrayBuffer())
        expect(image.subarray(0,8).toString('hex')).toBe('89504e470d0a1a0a')
        expect([image.readUInt32BE(16),image.readUInt32BE(20)]).toEqual([...size])
        expect(image.includes('must-not-escape')).toBe(false)
      }
    }
    expect((await get(sent,undefined,'a'.repeat(64))).status).toBe(404)
    for(const disabled of ['0',join(root,'missing')]){
      env.WEB_RUNTIME_FFMPEG=disabled
      expect((await get(msg)).status).toBe(404)
      expect((await get(msg,'?thumb=1')).status).toBe(404)
      expect(Buffer.from(await (await get(sent,'')).arrayBuffer())).toEqual(bytes)
    }
    delete env.WEB_RUNTIME_FFMPEG
    writeFileSync(file,Buffer.concat([bytes,Buffer.of(0)]))
    expect((await get(msg)).status).toBe(404)
  }finally{rmSync(root,{recursive:true,force:true})}
})
