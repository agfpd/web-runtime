import { expect, test } from 'bun:test'
import { photoInfo, photoKind } from '../client/attachments/photo-source.mjs'

// Just the preflight headers; no image decoder or platform codec needed.
const u16=n=>[n>>>8,n&255],u32=n=>[...u16(n>>>16),...u16(n&65535)]
const text=s=>Array.from(s,c=>c.charCodeAt(0))
const file=bytes=>new File([Uint8Array.from(bytes)],'not-a-photo.txt',{type:'text/plain'})
const segment=(code,data)=>[255,code,...u16(data.length+2),...data]
function jpeg(w,h,orientation,little=false){
  const tiff=[0x4d,0x4d,0,42,0,0,0,8,0,1,1,18,0,3,0,0,0,1,0,orientation,0,0,0,0,0,0]
  const le=[0x49,0x49,42,0,8,0,0,0,1,0,18,1,3,0,1,0,0,0,orientation,0,0,0,0,0,0,0]
  return [255,216,...segment(226,text('ICC_PROFILE\0')),255,...segment(226,[77,80,70,0,255,192]),
    ...segment(225,[...text('Exif\0\0'),...(little?le:tiff)]),
    ...segment(194,[8,...u16(h),...u16(w),1,1,17,0]),...segment(218,[1,1,0,0,63,0])]
}
test('JPEG preflight skips MPF/ICC, reads both TIFF byte orders and bounds a progressive frame',async()=>{
  for(let orientation=1;orientation<=8;orientation++){
    const bytes=jpeg(8064,6048,orientation,orientation%2)
    expect(photoKind(Uint8Array.from(bytes.slice(0,32)))).toBe('jpeg')
    expect(await photoInfo(file(bytes),'jpeg')).toEqual({width:8064,height:6048,orientation})
  }
  await expect(photoInfo(file(jpeg(8000,6501,1)),'jpeg')).rejects.toThrow('dimensions')
  await expect(photoInfo(file(jpeg(12001,2,1)),'jpeg')).rejects.toThrow('dimensions')
  await expect(photoInfo(file(jpeg(1000,0,1)),'jpeg')).rejects.toThrow('header')
  await expect(photoInfo(file(jpeg(1000,800,6).slice(0,-1)),'jpeg')).rejects.toThrow('header')
})

const box=(type,...data)=>[...u32(8+data.length),...text(type),...data]
const extent=(w,h)=>box('ispe',...u32(0),...u32(w),...u32(h))
function heif(width,height,primary=2){
  const props=box('ipco',...extent(512,512),...extent(width,height))
  const assoc=box('ipma',...u32(0),...u32(2),0,1,1,129,0,2,1,130)
  return [...box('ftyp',...text('heic'),...u32(0),...text('mif1')),
    ...box('meta',...u32(0),...box('pitm',...u32(0),...u16(primary)),...box('iprp',...props,...assoc))]
}
test('HEIC checks the whole grid, not a tile, unrelated bytes or an AVIF brand',async()=>{
  const bytes=heif(5712,4284)
  expect(photoKind(Uint8Array.from(bytes.slice(0,32)))).toBe('heic')
  expect(await photoInfo(file(bytes),'heic')).toEqual({width:5712,height:4284,orientation:1})
  await expect(photoInfo(file(heif(8200,6400)),'heic')).rejects.toThrow('dimensions')
  await expect(photoInfo(file(heif(400,300,3)),'heic')).rejects.toThrow('header')
  await expect(photoInfo(file(bytes.slice(0,-1)),'heic')).rejects.toThrow('header')
  await expect(photoInfo(file([...bytes.slice(0,20),...box('mdat',...extent(100,100))]),'heic')).rejects.toThrow('header')
  expect(photoKind(Uint8Array.from(box('ftyp',...text('mif1'),...u32(0),...text('avif'))))).toBe('')
})

test('PNG keeps its original raster limits; content must match the selected reader',async()=>{
  const png=w=>[137,80,78,71,13,10,26,10,...u32(13),...text('IHDR'),...u32(w),...u32(4000),8,2,0,0,0,...u32(0)]
  expect(await photoInfo(file(png(4000)),'png')).toEqual({width:4000,height:4000,orientation:1})
  await expect(photoInfo(file(png(4001)),'png')).rejects.toThrow('dimensions')
  await expect(photoInfo(file(png(4000)),'jpeg')).rejects.toThrow('header')
})
