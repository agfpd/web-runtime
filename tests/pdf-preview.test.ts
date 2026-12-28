import {expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {inflateSync} from 'node:zlib'
import {pdfPreview} from '../src/pdfPreview.ts'
import {MessageHub,startConsoleServer} from '../src/server.ts'

// ASCII offsets are byte offsets. One text page, a rotated crop, then a blank
// page the size of the first to distinguish rendering from a white bitmap.
function report(){
  const text='1 0 0 rg 0 0 595 842 re f 0 0 0 rg BT /F1 32 Tf 40 320 Td (Report) Tj ET\n'
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] /MediaBox [0 0 595 842] /Resources << /Font << /F1 6 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>',
    '<< /Type /Page /Parent 2 0 R /Contents 7 0 R /Rotate 90 /CropBox [40 100 140 500] >>',
    '<< /Type /Page /Parent 2 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${text.length} >>\nstream\n${text}endstream`,
  ]
  let pdf='%PDF-1.4\n'
  const offsets=objects.map((body,i)=>{
    const offset=pdf.length
    pdf+=`${i+1} 0 obj\n${body}\nendobj\n`
    return String(offset).padStart(10,'0')+' 00000 n \n'
  })
  const start=pdf.length,size=objects.length+1
  pdf+=`xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}`
  pdf+=`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(pdf)
}

test('PDF preview fails closed on missing, malformed, aborted or unsupported input',async()=>{
  const bytes=report(),signal=new AbortController().signal
  for(const page of [-1,0,1.5,4,99999,100000,NaN,Infinity])
    expect(await pdfPreview(bytes,signal,page)).toBeUndefined()
  for(const raw of ['<html>%PDF-','%PDF-1.4\ninvalid',''])
    expect(await pdfPreview(Buffer.from(raw),signal,1)).toBeUndefined()
  expect(await pdfPreview(bytes,AbortSignal.abort(),1)).toBeUndefined()
  if(process.platform!=='darwin')expect(await pdfPreview(bytes,signal,1)).toBeUndefined()
})

test.skipIf(process.platform!=='darwin')('PDF preview draws just the requested page and honors crop and rotation',async()=>{
  const bytes=report(),signal=new AbortController().signal
  const draw=async(page:number,width:number,height:number)=>{
    const result=await pdfPreview(bytes,signal,page)
    expect(result?.pages).toBe(3)
    const {image}=result!
    expect(image.subarray(0,8).toString('hex')).toBe('89504e470d0a1a0a')
    expect([image.readUInt32BE(16),image.readUInt32BE(20)]).toEqual([width,height])
    expect(image.length).toBeLessThanOrEqual(20*1024*1024)
    // A correct canvas size is insufficient: CoreGraphics can center a
    // tiny unscaled page in the middle. All PNG filters leave pixel 0,0
    // unchanged. Both A4 and the rotated crop must fill the bitmap.
    const chunks:Buffer[]=[]
    for(let i=8;i<image.length;){
      const n=image.readUInt32BE(i)
      if(image.toString('latin1',i+4,i+8)==='IDAT')chunks.push(image.subarray(i+8,i+8+n))
      i+=n+12
    }
    const rgb=inflateSync(Buffer.concat(chunks)).subarray(1,4)
    expect([...rgb]).toEqual(page===3?[255,255,255]:[255,0,0])
  }
  await draw(1,1447,2048)
  await draw(2,2048,512)
  await draw(3,1447,2048)
  const ctl=new AbortController()
  const request=pdfPreview(bytes,ctl.signal,1)
  ctl.abort()
  expect(await request).toBeUndefined()
})

test('owner-file page uses the recorded PDF grant and preserves the original download',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'web-pdf-')))
  const env={HOME:root,IAPEER_ROOT:root,IAPEER_TEST_SANDBOX:'1'}
  const hub=new MessageHub()
  const server=startConsoleServer({port:0,env,owner:'sample',hub,send:async()=>{throw Error('no send')}})
  try{
    const bytes=report(),hash=createHash('sha256').update(bytes).digest('hex')
    const dir=join(root,'state/iapeer/attachments/sample',hash)
    mkdirSync(dir,{recursive:true})
    const path=join(dir,'report.pdf')
    writeFileSync(path,bytes)
    const m=hub.record({dir:'in',peer:'echo',ts:new Date().toISOString(),text:'',
      attachments:[path,path],attachmentNames:['Report.PDF','Report.txt']})
    const base='http://127.0.0.1:'+server.port
    const {messages}=await (await fetch(base+'/api/messages?peer=echo')).json() as {messages:{files:{token:string}[]}[]}
    const [pdf,alias]=messages[0].files
    const prefix=base+'/api/owner-file/echo/'+m.id+'/'
    const url=prefix+'0/'+pdf.token
    const headers={'X-Iapeer-Peer':'echo'}
    for(const q of ['?page=0','?page=01','?page=%31','?page=1&page=1','?page=1&thumb=1','?page=100000','?page=4','?preview=1'])
      expect((await fetch(url+q,{headers})).status).toBe(404)
    for(const h of [{'X-Iapeer-Peer':'other'},{...headers,Range:'bytes=0-9'}])
      expect((await fetch(url+'?page=1',{headers:h})).status).toBe(404)
    for(const index of [0,1]) // wrong grant, then correct grant with non-PDF name
      expect((await fetch(prefix+index+'/'+alias.token+'?page=1',{headers})).status).toBe(404)
    const page=await fetch(url+'?page=2',{headers})
    if(process.platform==='darwin'){
      expect(page.status).toBe(200)
      expect(page.headers.get('X-PDF-Pages')).toBe('3')
      expect(page.headers.get('X-Photo-Preview')).toBe('png')
      expect(page.headers.get('Content-Type')).toBe('application/octet-stream')
      expect(page.headers.get('Content-Disposition')).toMatch(/^attachment;/)
      expect(page.headers.get('Cache-Control')).toContain('no-store')
      const image=Buffer.from(await page.arrayBuffer())
      expect(image.subarray(0,8).toString('hex')).toBe('89504e470d0a1a0a')
      expect([image.readUInt32BE(16),image.readUInt32BE(20)]).toEqual([2048,512])
    }else expect(page.status).toBe(404)
    const original=await fetch(url,{headers})
    expect(original.headers.has('X-PDF-Pages')).toBe(false)
    expect(Buffer.from(await original.arrayBuffer())).toEqual(bytes)
    writeFileSync(path,bytes.toString().replace('Report','Edited')) // valid PDF, stale hash
    expect((await fetch(url+'?page=1',{headers})).status).toBe(404)
  }finally{server.stop(true);rmSync(root,{recursive:true,force:true})}
})
