import {test,expect} from 'bun:test'
import {randomUUID,createHash} from 'node:crypto'
import {PhotoStage} from '../src/photoStage.ts'

test('direct photo RAM: bind tab, peer, chunk order, checksum, expiry, cancellation and atomic consumption',async()=>{
 let now=0
 const stage=new PhotoStage(()=>now)
 const part=524288,b=Buffer.alloc(part+123,42)
 b.set([0xff,0xd8,0xff])
 const origin='http://127.0.0.1:8787'
 const headers={origin,'sec-fetch-site':'same-origin','x-session-family':randomUUID(),'x-iapeer-peer':'echo',
  'x-owner':'1','x-upload-kind':'photo','x-upload-size':String(b.length),'x-upload-sha256':createHash('sha256').update(b).digest('hex')}
 const post=(id:string,path:string,offset=0,extra={},bytes=b)=>{
  const data=path==='part'?bytes.subarray(offset,offset+part):Buffer.from('{}')
  const req=new Request(origin+'/api/photo-'+path,{method:'POST',headers:{...headers,'x-chat-id':id,'content-length':String(data.length),
    'content-type':path==='part'?'application/octet-stream':'application/json',
    ...(path==='part'?{'x-upload-offset':String(offset)}:{}),...extra},body:data})
  return stage.part(req,path!=='part').then(r=>r.status)
 }
 const send=(peer='echo',extra={})=>new Request(origin+'/api/send',{method:'POST',headers:{...headers,'x-chat-id':randomUUID(),'x-iapeer-peer':peer,...extra}})
 const mark=(id:string)=>new File(['1'],'.stage-'+id+'.jpg',{type:'application/octet-stream'})
 const [id,other]=[randomUUID(),randomUUID()] as const
 try{
  expect(await post(id,'part',part)).toBe(409)
  expect(await post(id,'part',0,{origin:'https://elsewhere.example'})).toBe(403)
  expect(await post(id,'part')).toBe(200)
  expect(await post(id,'check')).toBe(200)
  expect(await post(id,'part')).toBe(200)
  expect(await post(id,'part',0,{},Buffer.alloc(b.length))).toBe(409)
  expect(await post(id,'part',part)).toBe(200)
  expect(await post(id,'check')).toBe(204)
  expect(await stage.resolve(send('alpha'),'alpha',[mark(id)])).toBeUndefined()
  expect(await stage.resolve(send('echo',{'x-session-family':randomUUID()}),'echo',[mark(id)])).toBeUndefined()
  expect(await stage.resolve(send(),'echo',[mark(id),mark(other)])).toBeUndefined()
  expect(await stage.resolve(send(),'echo',[mark(id),mark(id)])).toBeUndefined()
  const results=await Promise.all([1,2].map(()=>stage.resolve(send(),'echo',[mark(id),new File(['notes'],'doc.txt')])))
  expect(results.filter(Boolean)).toHaveLength(1)
  const files=results.find(Boolean)!
  expect(Buffer.from(await files[0]!.arrayBuffer()).equals(b)).toBe(true)
  expect(await files[1]!.text()).toBe('notes')
  expect(await post(id,'part')).toBe(409)
  expect(await post(other,'part')).toBe(200)
  expect(await post(other,'part',part,{},Buffer.alloc(b.length))).toBe(422)
  const cancel=randomUUID()
  expect(await post(cancel,'part')).toBe(200)
  expect(await post(cancel,'cancel')).toBe(204)
  expect(await post(cancel,'part',part)).toBe(409)
  const exp=randomUUID()
  expect(await post(exp,'part')).toBe(200)
  expect(await post(exp,'part',part)).toBe(200)
  now=1799999
  expect(await post(exp,'check')).toBe(204)
  expect(await post(exp,'part',part)).toBe(200)
  now++
  expect(await post(exp,'check')).toBe(410)
  expect(await stage.resolve(send(),'echo',[mark(exp)])).toBeUndefined()
 }finally{stage.stop()}
})

test('direct staged video: resume after lost ack, bind kind, preserve originals and consume batch once',async()=>{
  const stage=new PhotoStage()
  const part=524288
  const origin='http://127.0.0.1:8787', peer='echo'
  const scope={origin,'sec-fetch-site':'same-origin','x-session-family':randomUUID(),'x-iapeer-peer':peer,'x-owner':'1'}
  const data=Buffer.alloc(part+7,17);data.write('ftypqt  ',4)
  const id=randomUUID(),other=randomUUID()
  async function upload(key:string,offset?:number,kind='video',bytes=data){
    const chunk=offset!==undefined
    const body=chunk?bytes.subarray(offset,offset+part):Buffer.from('{}')
    const headers={...scope,'x-chat-id':key,'x-upload-size':String(bytes.length),'x-upload-kind':kind,
      'x-upload-sha256':createHash('sha256').update(bytes).digest('hex'),'content-length':String(body.length),
      'content-type':chunk?'application/octet-stream':'application/json',...(chunk?{'x-upload-offset':String(offset)}:{})}
    return stage.part(new Request(origin+'/api/photo-'+(chunk?'part':'check'),{method:'POST',headers,body}),!chunk)
  }
  const send=new Request(origin+'/api/send',{method:'POST',headers:{...scope,'x-chat-id':randomUUID()}})
  const ref=(key:string,name='камера.MOV')=>new File(['1'],'.stage-'+key+'.video-'+name)
  try{
    for(const key of [id,other]){
      expect((await upload(key)).status).toBe(410)
      expect((await upload(key,0)).status).toBe(200)
      expect(await (await upload(key)).json()).toEqual({next:part})
      expect((await upload(key,part,'photo')).status).toBe(409)
      expect((await upload(key,part)).status).toBe(200)
      expect((await upload(key)).status).toBe(204)
    }
    for(const bad of ['.secret.mov','image.jpg','f.webm','bad:one.mp4','bad"one.mov'])
      expect(await stage.resolve(send,peer,[ref(id,bad)])).toBeUndefined()
    expect(await stage.resolve(send,peer,[ref(id),ref(id)])).toBeUndefined()
    expect(await stage.resolve(send,peer,[new File(['1'],'.stage-'+id+'.jpg')])).toBeUndefined()
    const out=await stage.resolve(send,peer,[ref(id),new File(['doc'],'a.txt'),ref(other)])
    expect(out?.map(f=>f.name)).toEqual(['камера.MOV','a.txt','камера.MOV'])
    for(const i of [0,2])expect(Buffer.from(await out![i]!.arrayBuffer()).equals(data)).toBe(true)
    expect((await upload(id)).status).toBe(409)
    expect(await stage.resolve(send,peer,[ref(id)])).toBeUndefined()
    expect((await upload(randomUUID(),0,'video',Buffer.from('0000ftypheic'))).status).toBe(422)
    const webm=randomUUID()
    expect((await upload(webm,0,'video',Buffer.from([26,69,223,163,1]))).status).toBe(200)
    expect((await stage.resolve(send,peer,[ref(webm,'sample.webm')]))?.length).toBe(1)
  }finally{stage.stop()}
})
