import { gateLocked } from '../connection/gate.js';
import { firstAt, flowRows } from '../history/position.js';
import { $, chatLog, phoneLayout } from './dom.js';

// ── wiring ───────────────────────────────────────────────────────────────────
// Reconstruct just the strips under the controls. No screen capture, cloned
// DOM, new resource loads, workers or persistent scene graph. Only our
// own temporary drawing is sampled, never the page or an external image.
function refractEdges(){
  if(!CSS.supports('backdrop-filter:blur(1px)')&&!CSS.supports('-webkit-backdrop-filter:blur(1px)'))return;
  const scratch=document.createElement('canvas');
  const ink=scratch.getContext('2d',{willReadFrequently:true});
  if(!ink?.roundRect||!window.ResizeObserver)return;
  const levels=Array.from({length:3},()=>document.createElement('canvas'));
  const surfaces=[scratch,...levels];
  function release(){for(const surface of surfaces)surface.width=0}
  const reduce=matchMedia('(prefers-reduced-transparency:reduce),(prefers-contrast:more),(prefers-reduced-motion:reduce)');
  const controls=document.querySelectorAll('#peerPill,#island,header .title,#filterWrap,#settingsOpen,#legend,#back,#chatPeer,#limits,#latest,#composer button,#inputLens,#recBar,#recSend,#recCancel,#speechNotice,#peerAvatar');
  const panes=new Map();
  let frame=0,suspended=false;
  function clear(){
    cancelAnimationFrame(frame);frame=0;
    for(const [el,pane] of panes){
      pane.width=pane.height=0;
      pane.remove();
    }
    panes.clear();
    release();
  }
  function intersects(r,band){
    return r.width>0&&r.height>0&&r.bottom>band.top&&r.top<band.bottom&&r.right>band.left&&r.left<band.right;
  }
  // Layout, not a second line-breaking algorithm, determines glyph positions.
  // Skip pathological nodes instead of measuring unbounded transcripts.
  function letters(node,style,band){
    if(!node.length||node.length>4096||!node.data.trim())return;
    const range=document.createRange();
    range.selectNodeContents(node);
    const lines=range.getClientRects();
    if(!lines.length||lines.length>120)return;
    ink.font=style.fontWeight+' '+style.fontSize+' '+style.fontFamily;
    ink.textBaseline='middle';
    ink.fillStyle=style.color;
    // Scatter only letter strokes before refraction. Offset their source
    // outside the scratch strip so even a sharp ray sees only the penumbra.
    const t=ink.getTransform();
    ink.shadowColor=style.color;
    ink.shadowBlur=4*t.a;
    ink.shadowOffsetX=scratch.width*2;
    ink.fillStyle='#000';
    ink.globalAlpha*=.58;
    let start=0;
    for(const r of lines){
      if(r.top>=band.bottom)break;
      if(!r.width)continue;
      let end=node.length;
      if(lines.length>1){
        let lo=start,hi=end;
        while(lo<hi){
          const m=(lo+hi)>>1;
          range.setStart(node,m);range.setEnd(node,m+1);
          const box=range.getBoundingClientRect();
          if(box.top>=r.bottom-1)hi=m;
          else lo=m+1;
        }
        end=lo;
      }
      if(intersects(r,band)){
        const text=node.substringData(start,end-start).replace(/[\r\n]/g,'');
        ink.fillText(text,r.x-ink.shadowOffsetX/t.a,r.y+r.height*.5,r.width);
      }
      start=end;
    }
  }
  function layer(el,band,budget){
    if(--budget.left<0)return;
    const r=el.getBoundingClientRect();
    if(!intersects(r,band))return;
    const s=getComputedStyle(el);
    if(s.visibility!=='visible'||s.opacity==='0')return;
    ink.save();
    ink.globalAlpha*=Number(s.opacity);
    const portrait=el.classList.contains('portrait');
    ink.beginPath();
    ink.roundRect(r.x,r.y,r.width,r.height,portrait?r.width/2:
      [s.borderTopLeftRadius,s.borderTopRightRadius,s.borderBottomRightRadius,s.borderBottomLeftRadius].map(v=>parseFloat(v)||0));
    if(portrait){
      const h=Number(s.getPropertyValue('--h'));
      const gradient=ink.createLinearGradient(r.left,r.top,r.left+r.width*.5,r.bottom);
      gradient.addColorStop(0,'hsl('+h+' 82% 68%)');
      gradient.addColorStop(1,'hsl('+(h+22)+' 74% 49%)');
      ink.fillStyle=gradient;
    }else ink.fillStyle=s.backgroundColor;
    ink.fill();
    if(portrait||s.overflow!=='visible'||el.tagName==='IMG')ink.clip();
    if(el.tagName==='IMG'&&el.complete&&el.naturalWidth&&new URL(el.currentSrc).origin===location.origin){
      const scale=Math.max(r.width/el.naturalWidth,r.height/el.naturalHeight);
      const w=el.naturalWidth*scale,h=el.naturalHeight*scale;
      if(!portrait&&r.width>=100&&r.height>=80)(band.photos??=[]).push(r);
      ink.drawImage(el,r.x+(r.width-w)/2,r.y+(r.height-h)/2,w,h);
    }else for(let n=el.firstChild;n&&budget.left>0;n=n.nextSibling){
      if(n.nodeType===1)layer(n,band,budget);
      else if(n.nodeType===3){budget.left--;ink.save();letters(n,s,band);ink.restore()}
    }
    ink.restore();
  }
  function strip(list,band,scale){
    scratch.width=16*Math.ceil((band.right-band.left)*scale/16);
    scratch.height=16*Math.ceil((band.bottom-band.top)*scale/16);
    ink.setTransform(scale,0,0,scale,-band.left*scale,-band.top*scale);
    ink.fillStyle=getComputedStyle(document.body).backgroundColor;
    ink.fillRect(band.left,band.top,scratch.width/scale,scratch.height/scale);
    const viewport=list.getBoundingClientRect();
    ink.beginPath();ink.rect(viewport.x,viewport.y,viewport.width,viewport.height);ink.clip();
    const budget={left:240};
    // Both feeds are ordered vertical stacks. Seek the first intersecting
    // row, not the first glyph: short bubbles need not cross the centre.
    const rows=list===chatLog?flowRows():list.children;
    const lo=firstAt(rows,band.top);
    for(let i=lo;i<rows.length&&budget.left>0;i++){
      if(rows[i].getBoundingClientRect().top>band.bottom)break;
      layer(rows[i],band,budget);
    }
  }
  // Halve exactly on each pass: adjacent samples contribute together
  // instead of skipping over strokes.
  function diffuse(photo){
    if(!photo)for(let i=1;i<surfaces.length;i++){
      const prev=surfaces[i-1],next=surfaces[i];
      next.width=prev.width/2;next.height=prev.height/2;
      next.getContext('2d',{willReadFrequently:true}).drawImage(prev,0,0,next.width,next.height);
    }
    // One binomial pass at 1/8 resolution. Reconstruct between the
    // sample centres explicitly: some WebKit backends upscale in blocks.
    const low=levels.at(photo?-2:-1),w=low.width,h=low.height;
    const a=low.getContext('2d').getImageData(0,0,w,h).data;
    const b=new Uint8ClampedArray(a.length);
    for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
      for(let c=0;c<3;c++){
        const i=4*(y*w+x)+c,j=i-w*4,k=i+w*4;
        b[i]=(photo ? .75*a[i] : 0)+(photo ? .25 : 1)*(4*a[i]+2*(a[i-4]+a[i+4]+a[j]+a[k])+a[j-4]+a[j+4]+a[k-4]+a[k+4])/16;
      }
    }
    a.fill(0);
    return b;
  }
  // Mix scales only inside a photo. Softening a whole control less when
  // a single corner crosses a photo makes adjacent lettering flash sharp.
  function photoLayer(band,scale,soft,medium) {
    const w=scratch.width/4,h=scratch.height/4;
    for(const r of band.photos){
      const left=(r.left-band.left)*scale/4,right=(r.right-band.left)*scale/4;
      const top=(r.top-band.top)*scale/4,bottom=(r.bottom-band.top)*scale/4;
      for(let y=Math.max(0,Math.floor(top));y<Math.min(h,bottom);y++)
        for(let x=Math.max(0,Math.floor(left));x<Math.min(w,right);x++){
          medium[4*(y*w+x)+3]=255*Math.min(1,Math.max(0,Math.min(x+.5-left,right-x-.5,y+.5-top,bottom-y-.5)/3));
        }
    }
    // Upsample the 1/8 background to the same grid as the 1/4 detail.
    for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
      const i=4*(y*w+x),u=4*(((y-1)>>1)*(w/2)+((x-1)>>1)),v=u+w*2;
      const fx=x%2 ? .25 : .75,fy=y%2 ? .25 : .75,mix=medium[i+3]/255;
      for(let c=0;c<3;c++){
        const top=soft[u+c]*(1-fx)+soft[u+c+4]*fx;
        const bottom=soft[v+c]*(1-fx)+soft[v+c+4]*fx;
        medium[i+c]=medium[i+c]*mix+(1-mix)*(top*(1-fy)+bottom*fy);
      }
    }
  }
  function bend({el,r,radius,border},band,scale,pixels,soft,dark,photo){
    let pane=panes.get(el);
    if(!pane){
      pane=document.createElement('canvas');
      pane.className='refraction';
      pane.setAttribute('aria-hidden','true');
      panes.set(el,pane);
    }
    // The containing block for an absolute child is the padding box.
    // Cover the border box measured below, including transparent borders.
    if(pane.insetSize!==border){
      pane.insetSize=border;
      pane.style.inset=-border+'px';
      pane.style.width=pane.style.height='calc(100% + '+(2*border)+'px)';
    }
    const w=r.width,h=r.height;
    const width=Math.ceil(w*scale),height=Math.ceil(h*scale);
    if(pane.width!==width)pane.width=width;
    if(pane.height!==height)pane.height=height;
    const ctx=pane.getContext('2d');
    // Cache geometry only. Along the straight sides the displacement is
    // normal to the edge, continuously rotating through the corners.
    const start=Math.round((r.top-band.top)*scale)*scratch.width+Math.round((r.left-band.left)*scale);
    const key=[width,height,radius,scratch.width,scale].join(':');
    if(pane.profile?.key!==key){
      const offsets=new Int32Array(width*height),alpha=new Uint8Array(width*height);
      const R=Math.max(1,Math.min(radius*scale,width/2,height/2));
      const depth=Math.min(15*scale,height*.43,width*.43,R);
      const rim=new Uint8Array(width*height);
      for(let y=0;y<height;y++)for(let x=0;x<width;x++){
        const dx=x+.5-Math.min(width-R,Math.max(R,x+.5));
        const dy=y+.5-Math.min(height-R,Math.max(R,y+.5));
        // CSS clips the rounded edge once at device resolution. Extend
        // the sampled colour beneath it; a second raster mask leaves arcs.
        const len=Math.hypot(dx,dy),d=Math.max(0,R-len);
        const i=y*width+x;
        if(el.id==='peerAvatar'&&d>=3*scale)continue;
        if(!len||d>=depth){
          offsets[i]=y*scratch.width+x;
          alpha[i]=1;
          continue;
        }
        // A ray entering at depth t samples depth 1-(1-t)^2.5.
        // This is monotone and fixes both endpoints. Never fold the
        // visible exterior back into the rim as a second line of type.
        const t=d/depth,shift=(d-depth*(1-(1-t)**2.5))/len;
        // Two grazing highlights. Cache the normal response, never the scene.
        const glint=(.48*dx+.88*dy)/len;
        rim[i]=Math.round(Math.max(0,1-d/scale)*(20+84*glint**4));
        offsets[i]=Math.round(y+dy*shift)*scratch.width+Math.round(x+dx*shift);
        alpha[i]=1+Math.round(254*(1-t)**2);
      }
      pane.profile={key,offsets,alpha,rim};
    }
    const {offsets,alpha,rim}=pane.profile;
    const image=ctx.createImageData(width,height),to=image.data;
    const action=el.id==='cmdBtn'||el.id==='recSend'||el.id==='sendBtn'&&!el.disabled;
    const picture=photo&&band.photos.some(p=>p.left<r.right&&p.right>r.left&&p.top<r.bottom&&p.bottom>r.top);
    const shift=picture?2:3, step=1<<shift;
    const stride=scratch.width/step, origin=(step-1)/2;
    if(picture)soft=photo;
    for(let i=0;i<alpha.length;i++){
      if(!alpha[i])continue;
      const sample=start+offsets[i],a=sample*4,b=i*4;

      const x=sample%scratch.width-origin,y=Math.floor(sample/scratch.width)-origin;
      const u=4*((y>>shift)*stride+(x>>shift)),v=u+4*stride;
      const fx=(x%step)/step,fy=(y%step)/step;
      const m=picture?((soft[u+3]*(1-fx)+soft[u+7]*fx)*(1-fy)+(soft[v+3]*(1-fx)+soft[v+7]*fx)*fy)/255:0;
      const max=action?128:211+37*m;
      const sharp=(alpha[i]-1)*(.46+.30*m)/254;
      for(let c=0;c<3;c++){
        const top=soft[u+c]*(1-fx)+soft[u+c+4]*fx;
        const bottom=soft[v+c]*(1-fx)+soft[v+c+4]*fx;
        const blurred=top*(1-fy)+bottom*fy;
        const k=a+c;
        const edge=(pixels[k]*2+pixels[k-4]+pixels[k+4])/4;
        const ray=blurred+sharp*(edge-blurred);
        const lift=dark&&!action?32:0;
        const tint=ray+lift*(1-ray/255);
        to[b+c]=tint+rim[i]*((dark||action?255:0)-tint)/255;
      }
      // Keep polarity and action tint even when a bright row crosses
      // white glyphs. Avoid a hard luminance clamp on large shapes.
      const luma=(to[b]*54+to[b+1]*183+to[b+2]*19)/256;
      if(m){
        for(let c=0;c<3;c++)to[b+c]+=.22*m*(to[b+c]-luma);
      }
      const contrast=dark||action?luma:255-luma;
      const transfer=max/(1+contrast*contrast/69000);
      to[b+3]=transfer+sharp*(244-transfer);
    }
    ctx.putImageData(image,0,0);
    to.fill(0);
    if(pane.parentElement!==el)el.append(pane);
  }
  function paint(){
    frame=0;
    if(suspended||gateLocked()||document.hidden||reduce.matches||
       !document.body.dataset.access||document.documentElement.classList.contains('short'))return clear();
    const chat=document.body.classList.contains('chatting');
    const wide=!phoneLayout.matches;
    if(wide&&!chat)return clear();
    const list=$(chat?'log':'peers'),scale=Math.min(wide?1:1.5,devicePixelRatio);
    const dark=getComputedStyle(document.body).backgroundColor==='rgb(0, 0, 0)';
    const groups=[];
    const visible=new Set();
    for(const el of controls){
      const panel=el.id==='peerPill'||el.id==='island';
      if(wide?!panel&&el.id!=='latest':panel)continue;
      const r=el.getBoundingClientRect();
      if(!r.width||!r.height||r.width>1024||r.height>240||!!el.closest('#chat')!==chat)continue;
      const style=getComputedStyle(el);
      const corner=style.borderTopLeftRadius,border=parseFloat(style.borderLeftWidth)||0;
      const radius=Math.min(corner.endsWith('%')?r.width/2:parseFloat(corner)||0,r.height/2,r.width/2);
      visible.add(el);
      let group=groups.find(g=>r.top<=g.bottom+16&&r.bottom>=g.top-16);
      if(!group)groups.push(group={top:r.top,bottom:r.bottom,items:[]});
      group.top=Math.min(group.top,r.top-16);group.bottom=Math.max(group.bottom,r.bottom+16);
      group.items.push({el,r,radius,border});
    }
    for(const [el,pane] of panes)if(!visible.has(el)){
      pane.width=pane.height=0;pane.remove();panes.delete(el);
    }
    try{
      for(const group of groups){
        group.left=wide?Math.floor(Math.min(...group.items.map(x=>x.r.left)))-16:-16;
        group.right=wide?Math.ceil(Math.max(...group.items.map(x=>x.r.right)))+16:list.clientWidth+16;
        strip(list,group,scale);
        const pixels=ink.getImageData(0,0,scratch.width,scratch.height).data;
        let soft,photo;
        try{
          soft=diffuse();
          if(group.photos){photo=diffuse(true);photoLayer(group,scale,soft,photo)}
          for(const item of group.items)bend(item,group,scale,pixels,soft,dark,photo);
        }finally{pixels.fill(0);soft?.fill(0);photo?.fill(0)}
      }
    }catch{clear()}
    finally{release()}
  }
  function update(){if(!frame&&!suspended&&!document.hidden)frame=requestAnimationFrame(paint)}
  const resize=new ResizeObserver(update);
  const changes=new MutationObserver(update);
  const replaced=new MutationObserver(records=>{
    if(records.some(r=>panes.has(r.target)&&Array.from(r.removedNodes).includes(panes.get(r.target))))update();
  });
  for(const el of controls){
    if(el.id==='latest')changes.observe(el,{attributes:true,attributeFilter:['hidden']});
    else resize.observe(el);
    replaced.observe(el,{childList:true});
  }
  for(const id of ['log','peers']){
    const list=$(id);
    list.addEventListener('scroll',update,{passive:true});
    list.addEventListener('load',update,true);
    changes.observe(list,{subtree:true,childList:true,characterData:true});
  }
  changes.observe($('sendBtn'),{attributes:true,attributeFilter:['class','disabled']});
  changes.observe(document.body,{attributes:true,attributeFilter:['class','data-access']});
  changes.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme','class']});
  for(const media of [reduce,phoneLayout,matchMedia('(prefers-color-scheme:dark)')])media.addEventListener('change',update);
  window.addEventListener('gate-suspend',()=>{suspended=true;clear()});
  window.addEventListener('gate-resume',()=>{suspended=false;update()});
  window.addEventListener('pagehide',clear);
  window.visualViewport?.addEventListener('resize',update);
  window.addEventListener('pageshow',update);
  document.addEventListener('visibilitychange',()=>document.hidden?clear():update());
  update();
}
refractEdges();
