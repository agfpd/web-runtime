import {execFile} from 'node:child_process'

// Only this constant is code. Input is the verified journal snapshot on stdin,
// never a filename, URL or script parameter. ImageIO runs outside the router.
const decoder = `
ObjC.import("Foundation")
ObjC.import("ImageIO")
function run(args){
const data=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
const source=$.CGImageSourceCreateWithData(data,null)
if(Number($.CGImageSourceGetStatus(source))!==0||Number($.CGImageSourceGetStatusAtIndex(source,0))!==0)throw Error()
const type=ObjC.unwrap(ObjC.castRefToObject($.CGImageSourceGetType(source)))
if(type!=='public.jpeg'&&type!=='public.png')throw Error()
const p=ObjC.castRefToObject($.CGImageSourceCopyPropertiesAtIndex(source,0,null))
const w=p.objectForKey(ObjC.castRefToObject($.kCGImagePropertyPixelWidth)).integerValue,h=p.objectForKey(ObjC.castRefToObject($.kCGImagePropertyPixelHeight)).integerValue
if(!(w>0&&h>0&&w*h<=32000000&&w<=16384&&h<=16384&&Number($.CGImageSourceGetCount(source))===1))throw Error()
const opts=$.NSMutableDictionary.alloc.init
opts.setObjectForKey($(true),ObjC.castRefToObject($.kCGImageSourceCreateThumbnailFromImageAlways))
opts.setObjectForKey($(true),ObjC.castRefToObject($.kCGImageSourceCreateThumbnailWithTransform))
// Share a 5 MP preview budget across the message, not per attachment.
const edge=Math.min(Number(args[1]),Math.floor(Math.max(w,h)*Math.sqrt(5000000/(Number(args[0])*w*h))))
opts.setObjectForKey($(edge),ObjC.castRefToObject($.kCGImageSourceThumbnailMaxPixelSize))
const image=$.CGImageSourceCreateThumbnailAtIndex(source,0,opts)
const out=$.NSMutableData.alloc.init
const dest=$.CGImageDestinationCreateWithData(out,$('public.png'),1,null)
$.CGImageDestinationAddImage(dest,image,null)
if(!$.CGImageDestinationFinalize(dest))throw Error()
$.NSFileHandle.fileHandleWithStandardOutput.writeData(out)
}
`

const signature=Buffer.from('89504e470d0a1a0a','hex')
export function rasterHeader(b:Buffer){
  return b.subarray(0,8).equals(signature)||b.subarray(0,3).equals(Buffer.from([255,216,255]))
}

// Even a freshly encoded image can carry EXIF or a source colour profile.
// Admit only the pixel stream, palette and transparency from the encoder.
export function pixels(b:Buffer,maxEdge=2048){
  if(!b.subarray(0,8).equals(signature))return
  const chunks:Buffer[]=[signature]
  let data=false
  for(let i=8;i+12<=b.length;){
    const end=i+12+b.readUInt32BE(i)
    if(end>b.length)return
    const kind=b.toString('latin1',i+4,i+8)
    if(i===8&&(kind!=='IHDR'||end!==33||b.readUInt32BE(i+8)>maxEdge||b.readUInt32BE(i+12)>maxEdge))return
    if(['IHDR','PLTE','tRNS','IDAT','IEND'].includes(kind))chunks.push(b.subarray(i,end))
    if(kind==='IDAT')data=true
    if(kind==='IEND')return data&&end===b.length?Buffer.concat(chunks):undefined
    i=end
  }
}

export async function rasterPreview(bytes:Buffer,signal:AbortSignal,count:number,thumb=false){
  if(process.platform!=='darwin'||signal.aborted||!rasterHeader(bytes))return
  const maxEdge=thumb?640:2048
  return new Promise<Buffer|undefined>(resolve=>{
    const child=execFile('/usr/bin/osascript',['-l','JavaScript','-e',decoder,String(Math.min(20,Math.max(1,count))),String(maxEdge)],{
      env:{PATH:'/usr/bin:/bin'},encoding:'buffer',signal,timeout:8000,killSignal:'SIGKILL',maxBuffer:20*1024*1024,
    },(err,out)=>resolve(err||signal.aborted?undefined:pixels(out,maxEdge)))
    child.stdin!.on('error',()=>child.kill('SIGKILL'))
    child.stdin!.end(bytes)
  })
}
