import { photoInfo } from './photo-source.mjs';
export { cleanPhoto, photoProblem };

// Decoded pixels only. A 48 MP camera file must not allocate a 48 MP
// canvas. Ask the native decoder to subsample, then bound the actual
// oriented result independently (some decoders ignore resize options).
const PHOTO_EDGE=3200, PHOTO_PIXELS=8000000;
function fitPhoto(w,h,edge,pixels){
  const scale=Math.min(1,edge/Math.max(w,h),Math.sqrt(pixels/(w*h)));
  return {w:Math.max(1,Math.floor(w*scale)),h:Math.max(1,Math.floor(h*scale))};
}

async function decodePhoto(blob,kind,info){
  const {width,height,orientation}=info;
  const w=orientation>=5?height:width,h=orientation>=5?width:height;
  const target=fitPhoto(w,h,PHOTO_EDGE,PHOTO_PIXELS);
  if(kind!=='png'&&target.w<w&&window.createImageBitmap){
    // HEIF can use a container rotation rather than EXIF. Constrain the
    // short side and let the decoder supply its oriented aspect ratio.
    const size=kind==='heic'?{resizeWidth:Math.min(target.w,target.h)}:
      {resizeWidth:target.w,resizeHeight:target.h};
    try{
      const bitmap=await window.createImageBitmap(blob,{imageOrientation:'from-image',resizeQuality:'high',...size});
      return {image:bitmap,w:bitmap.width,h:bitmap.height,close:()=>bitmap.close()};
    }catch{} // A browser may support an image in <img> but not ImageBitmap.
  }
  const image=new Image(),url=URL.createObjectURL(blob);
  const close=()=>{image.removeAttribute('src');URL.revokeObjectURL(url)};
  try{
    image.src=url;
    await image.decode();
    return {image,w:image.naturalWidth,h:image.naturalHeight,close};
  }catch{
    close();
    throw Error(kind==='heic'?'heic':'decode');
  }
}

async function encodePhoto(source,type,edge,pixels){
  const {w,h}=fitPhoto(source.w,source.h,edge,pixels);
  const canvas=document.createElement('canvas');
  try{
    canvas.width=w;canvas.height=h;
    const g=canvas.getContext('2d');
    if(!g)throw Error('canvas');
    g.imageSmoothingQuality='high';
    g.drawImage(source.image,0,0,w,h);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,type,.94));
    if(!blob?.size||blob.type!==type)throw Error('canvas');
    return {blob,w,h};
  }finally{canvas.width=canvas.height=0}
}

async function cleanPhoto(file,kind){
  const info=await photoInfo(file,kind);
  const mime='image/'+kind;
  const source=await decodePhoto(file.type===mime?file:file.slice(0,file.size,mime),kind,info);
  try{
    if(!source.w||!source.h||source.w>12000||source.h>12000||source.w*source.h>52000000)throw Error('dimensions');
    const png=kind==='png',type=png?mime:'image/jpeg';
    const thumb=await encodePhoto(source,'image/png',288,288*288).catch(()=>null);
    let output;
    try{
      output=await encodePhoto(source,type,png?8192:PHOTO_EDGE,png?16000000:PHOTO_PIXELS);
    }catch{
      // Release the failed canvas before one smaller local attempt.
      // No upload has started and no source bytes are a fallback.
      try{output=await encodePhoto(source,type,2048,4000000)}
      catch{throw Error('canvas')}
    }
    return {...output,thumbnail:thumb?.blob};
  }finally{source.close()}
}

function photoProblem(error,kind){
  switch(error?.message){
    case 'dimensions':return kind==='png'?'PNG больше 16 Мп или 8192 пикселей по стороне.':
      'Фото больше 52 Мп или 12 000 пикселей по стороне.';
    case 'header':return 'Не удалось определить размер или формат фото.';
    case 'heic':return 'Браузер не смог открыть HEIC. Выберите JPEG или PNG.';
    case 'decode':return 'Браузер не смог прочитать снимок.';
    case 'canvas':return 'Не удалось создать уменьшенную копию фото.';
    case 'format':return 'Формат фото не поддерживается. Выберите JPEG, PNG или HEIC.';
    case 'unavailable':return 'Загрузка фото недоступна в этом сеансе.';
    case 'size':return 'Подготовленное фото больше 50 МБ.';
    default:return 'Не удалось прочитать файл с устройства.';
  }
}
