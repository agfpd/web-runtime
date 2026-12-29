export { photoKind, photoInfo };

// Preflight only. Never allocate a raster here, and never follow an
// offset into compressed data to guess a missing size.
function photoKind(bytes){
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'jpeg';
  if([137,80,78,71,13,10,26,10].every((n,i)=>bytes[i]===n))return 'png';
  if(bytes.length<16)return '';
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
  if(v.getUint32(4)!==0x66747970)return ''; // ftyp
  const end=v.getUint32(0),brand=i=>String.fromCharCode(...bytes.subarray(i,i+4));
  if(end<16||end>4096||end%4||!/^(heic|heix|heim|heis|mif1)$/.test(brand(8)))return '';
  // AVIF also uses the generic HEIF still-image brand.
  for(let i=16;i+4<=Math.min(bytes.length,end);i+=4)if(/^avi[fs]$/.test(brand(i)))return '';
  return 'heic';
}
function photoBounds(width,height,maxSide=12000,maxPixels=52000000){
  if(!width||!height)throw Error('header');
  if(width>maxSide||height>maxSide||width*height>maxPixels)throw Error('dimensions');
  return {width,height,orientation:1};
}

// Only the inline SHORT in IFD0. Offsets are relative to TIFF, bounded
// by this APP1, not the JPEG. Ignore thumbnails and auxiliary images.
function exifRotation(tiff){
  if(tiff.byteLength<8)return;
  const little=tiff.getUint16(0)===0x4949;
  if(!little&&tiff.getUint16(0)!==0x4d4d||tiff.getUint16(2,little)!==42)return;
  const first=tiff.getUint32(4,little);
  if(first<8||first+2>tiff.byteLength)return;
  const end=first+2+12*tiff.getUint16(first,little);
  if(end>tiff.byteLength)return;
  for(let i=first+2;i<end;i+=12){
    if(tiff.getUint16(i,little)!==0x112||tiff.getUint16(i+2,little)!==3||tiff.getUint32(i+4,little)!==1)continue;
    const orientation=tiff.getUint16(i+8,little);
    if(orientation>=1&&orientation<=8)return orientation;
  }
}
function jpegBounds(v){
  let i=2,frame,orientation;
  for(let count=0;count<1024;count++){
    if(v.getUint8(i)!==255)break;
    while(v.getUint8(i)===255)i++;
    const marker=v.getUint8(i++),size=v.getUint16(i),end=i+size;
    if(size<2||end>v.byteLength)break;
    if(marker===0xda){ // First scan only; do not traverse MPF payloads.
      if(!frame||size<8)break;
      return {...frame,orientation:orientation||1};
    }
    if(marker>=0xc0&&marker<=0xc2){
      if(frame||size<11||v.getUint8(i+2)!==8||size!==8+3*v.getUint8(i+7))break;
      // A DNL-dependent frame (zero height) has no pre-decode bound.
      frame=photoBounds(v.getUint16(i+5),v.getUint16(i+3));
    }else if(marker>=0xe0&&marker<=0xef){
      if(marker===0xe1&&size>=8&&v.getUint32(i+2)===0x45786966&&v.getUint16(i+6)===0)
        orientation??=exifRotation(new DataView(v.buffer,i+8,size-8));
    }else if(![0xc4,0xdb,0xdd,0xfe].includes(marker))break; // DHT, DQT, DRI, COM
    i=end;
  }
  throw Error('header');
}

// Walk only the HEIF property path. A byte pattern in mdat, Exif or a
// thumbnail is not evidence of the dimensions of the primary item.
function heifBoxes(v,start=0,end=v.byteLength){
  const boxes=[];
  for(let i=start;i<end;){
    if(i+8>end||boxes.length>=1024)throw Error('header');
    const type=String.fromCharCode(...new Uint8Array(v.buffer,v.byteOffset+i+4,4));
    let size=v.getUint32(i),head=8;
    if(size===1){
      if(i+16>end||v.getUint32(i+8))throw Error('header');
      size=v.getUint32(i+12);head=16;
    }
    if(!size&&type==='mdat')size=end-i;
    if(size<head||i+size>end)throw Error('header');
    if(type!=='mdat'||end===v.byteLength){
      boxes.push({type,data:new DataView(v.buffer,v.byteOffset+i+head,size-head)});
    }
    i+=size;
  }
  return boxes;
}
function heifBox(boxes,type){
  const found=boxes.filter(b=>b.type===type);
  if(found.length!==1)throw Error('header');
  return found[0].data;
}
function heifBounds(v,length){
  const metaBox=heifBox(heifBoxes(v,0,length),'meta');
  if(metaBox.getUint32(0)!==0)throw Error('header');
  const metaItems=heifBoxes(metaBox,4),primary=heifBox(metaItems,'pitm');
  if(primary.getUint8(0)>1)throw Error('header');
  const id=primary.getUint8(0)?primary.getUint32(4):primary.getUint16(4);
  const props=heifBoxes(heifBox(metaItems,'iprp'));
  const entries=heifBoxes(heifBox(props,'ipco'));
  // Apple grids list both a tile size and the assembled image. Bound
  // every spatial extent, not just the first (often a 512 x 512 tile).
  let width=0,height=0,found=false;
  for(const {type,data} of entries)if(type==='ispe'){
    if(data.byteLength!==12||data.getUint32(0))throw Error('header');
    const size=photoBounds(data.getUint32(4),data.getUint32(8));
    width=Math.max(width,size.width);height=Math.max(height,size.height);
  }
  // ipma entries use one-based property indices with an essential bit.
  for(const {type,data} of props)if(type==='ipma'){
    const version=data.getUint8(0),wide=data.getUint32(0)&1,count=data.getUint32(4);
    if(version>1||count>4096)throw Error('header');
    let i=8;
    for(let n=0;n<count;n++){
      const item=version?data.getUint32(i):data.getUint16(i);
      i+=version?4:2;
      const total=data.getUint8(i++);
      for(let k=0;k<total;k++){
        const index=wide?data.getUint16(i)&0x7fff:data.getUint8(i)&0x7f;
        i+=wide?2:1;
        if(index>entries.length)throw Error('header');
        if(item===id&&entries[index-1]?.type==='ispe')found=true;
      }
    }
    if(i!==data.byteLength)throw Error('header');
  }
  if(!found)throw Error('header');
  return photoBounds(width,height);
}
async function photoInfo(file,kind){
  try{
    const buffer=await file.slice(0,kind==='png'?33:1048576).arrayBuffer();
    const v=new DataView(buffer);
    if(!kind||photoKind(new Uint8Array(buffer))!==kind)throw Error('header');
    if(kind==='jpeg')return jpegBounds(v);
    if(kind==='heic')return heifBounds(v,file.size);
    if(buffer.byteLength===33&&v.getUint32(8)===13&&v.getUint32(12)===0x49484452)
      return photoBounds(v.getUint32(16),v.getUint32(20),8192,16000000);
  }catch(e){
    if(e?.message==='dimensions')throw e;
  }
  throw Error('header');
}
