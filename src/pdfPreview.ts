import {execFile} from 'node:child_process'
import {pixels} from './rasterPreview.ts'

// Use CoreGraphics' page drawing API, not a document viewer. Only the immutable
// snapshot enters stdin; no URL, journal path, script or file name from the PDF
// is opened. Never retry outside the sandbox if host support is unavailable.
const profile=`(version 1)
(allow default)
(deny network* process-fork file-write* file-read-data)
(allow file-read-data (literal "/") (literal "/usr/bin/osascript")
  (subpath "/System") (subpath "/usr/lib") (subpath "/Library/Fonts"))`

const edge=2048
const decoder=`
ObjC.import("Foundation")
ObjC.import("CoreGraphics")
ObjC.import("ImageIO")
function run(args){
  const data=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const pdf=$.CGPDFDocumentCreateWithProvider($.CGDataProviderCreateWithCFData(data))
  if(ObjC.castRefToObject(pdf).isNil()||$.CGPDFDocumentIsEncrypted(pdf))throw Error()
  const pages=Number($.CGPDFDocumentGetNumberOfPages(pdf))
  const index=Number(args[0])
  if(!(pages>=index&&pages<=99999))throw Error()
  const page=$.CGPDFDocumentGetPage(pdf,index)
  if(ObjC.castRefToObject(page).isNil())throw Error()
  const box=$.kCGPDFCropBox
  const crop=$.CGPDFPageGetBoxRect(page,box)
  const media=$.CGPDFPageGetBoxRect(page,$.kCGPDFMediaBox)
  const {width:w,height:h}=$.CGRectIntersection(crop,media).size
  const angle=Number($.CGPDFPageGetRotationAngle(page))
  if(!(w>0&&h>0&&w<=144000&&h<=144000)||angle%90)throw Error()
  const side=n=>Math.max(1,Math.round(${edge}*n/Math.max(w,h)))
  const pw=angle%180?h:w,ph=angle%180?w:h
  const width=side(pw),height=side(ph)
  const ctx=$.CGBitmapContextCreate(null,width,height,8,0,$.CGColorSpaceCreateDeviceRGB(),$.kCGImageAlphaNoneSkipLast)
  const dest=$.CGRectMake(0,0,width,height)
  $.CGContextSetRGBFillColor(ctx,1,1,1,1)
  $.CGContextFillRect(ctx,dest)
  // The page transform only scales DOWN. Map the rotated crop in points
  // to the full bitmap separately, including small pages on retina screens.
  $.CGContextScaleCTM(ctx,width/pw,height/ph)
  $.CGContextConcatCTM(ctx,$.CGPDFPageGetDrawingTransform(page,box,$.CGRectMake(0,0,pw,ph),0,true))
  $.CGContextDrawPDFPage(ctx,page)
  const out=$.NSMutableData.alloc.init
  const sink=$.CGImageDestinationCreateWithData(out,$("public.png"),1,null)
  $.CGImageDestinationAddImage(sink,$.CGBitmapContextCreateImage(ctx),null)
  if(!$.CGImageDestinationFinalize(sink))throw Error()
  const stream=$.NSFileHandle.fileHandleWithStandardOutput
  stream.writeData($(("00000"+pages).slice(-5)).dataUsingEncoding($.NSUTF8StringEncoding))
  stream.writeData(out)
}
`

export async function pdfPreview(bytes:Buffer,signal:AbortSignal,page:number):Promise<{image:Buffer,pages:number}|undefined>{
  if(process.platform!=='darwin'||signal.aborted||!Number.isInteger(page)||page<1||page>99999||
     bytes.length>50*1024*1024||bytes.toString('latin1',0,5)!=='%PDF-')return
  return new Promise(resolve=>{
    const child=execFile('/usr/bin/sandbox-exec',['-p',profile,'/usr/bin/osascript','-l','JavaScript','-e',decoder,String(page)],{
      cwd:'/',env:{PATH:'/usr/bin:/bin'},encoding:'buffer',signal,timeout:8000,killSignal:'SIGKILL',maxBuffer:5+20*1024*1024,
    },(err,out)=>{
      if(err||signal.aborted)return resolve(undefined)
      // Five ASCII digits followed by one freshly encoded PNG.
      const count=out.toString('latin1',0,5)
      if(!/^\d{5}$/.test(count)||Number(count)<page)return resolve(undefined)
      const image=pixels(out.subarray(5),edge)
      resolve(image&&{image,pages:Number(count)})
    })
    child.stdin?.on('error',()=>child.kill('SIGKILL'))
    child.stdin?.end(bytes)
  })
}
