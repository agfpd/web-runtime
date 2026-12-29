import { fileDetails, fileLabel } from './cards.js';
import { openDraftPhoto } from './draft-viewer.js';
import { batchError, draftStage, draftThumbnail, forgetPhoto, showTransfer, transfer } from './staging.js';
import { draftFiles, removeDraftFile, showSendError } from '../composer/drafts.js';
import { cancelWait, updateSendState } from '../composer/send.js';
import { generation, selected } from '../composer/visit.js';
import { gateLocked } from '../connection/gate.js';
import { $ } from '../ui/dom.js';
import { SVG_ } from '../ui/icons.js';
export { renderChips };

// Keep unchanged tiles (including their decoded pixels and touch targets)
// in place while other attachments are being prepared.
const draftTiles=new WeakMap();
function renderChips(){
  const box=$('chips'),left=box.scrollLeft;
  box.style.display=draftFiles.length?'flex':'none';
  const epoch=generation;
  for(const [i,f] of draftFiles.entries()){
    const thumb=draftThumbnail(f),j=draftStage(f),old=box.children[i],saved=draftTiles.get(old);
    const status=j?.status,video=!!j?.video,media=j&&!['invalid','document'].includes(status);
    if(saved?.f===f&&saved.epoch===epoch&&saved.thumb===thumb&&saved.j===j&&saved.status===status&&
        saved.video===video&&saved.blob===j?.blob&&saved.noPreview===j?.noPreview)continue;
    const chip=document.createElement('span'),btn=document.createElement('button');
    draftTiles.set(chip,{f,j,epoch,thumb,status,video,blob:j?.blob,noPreview:j?.noPreview});
    chip.className='chip';
    if(j)chip.dataset.photo=status;
    btn.type='button';btn.setAttribute('aria-label','Remove attachment '+(i+1));
    if(media){
      if(video)chip.dataset.video='1';
      const open=document.createElement('button');
      open.type='button';open.className='photo-open';open.disabled=!j.blob;
      open.setAttribute('aria-label',(video?'Открыть видео ':'Открыть фото ')+(i+1));
      open.onclick=()=>openDraftPhoto(f,i,epoch);
      const retained=saved?.f===f&&saved.thumb===thumb&&old.querySelector('img');
      if(retained)open.append(retained);
      else if(thumb){
        const img=new Image(),url=URL.createObjectURL(thumb);
        img.alt='';img.onload=img.onerror=()=>URL.revokeObjectURL(url);
        img.src=url;open.append(img);
      }else if(j.noPreview)open.textContent='Без превью';
      btn.className='photo-remove';
      btn.innerHTML='<span class="cross" aria-hidden="true">✕</span>';
      chip.append(open);
      if(['failed','expired'].includes(status)){
        const retry=document.createElement('button');
        retry.type='button';retry.className='photo-retry';retry.textContent='Повторить';
        retry.onclick=()=>{
          if(selected(j.peer,epoch)&&!gateLocked()&&draftStage(f)===j)transfer(f,j);
        };
        chip.append(retry);
      }else{
        const label=document.createElement('span');
        label.className='media-badge';chip.append(label);
        showTransfer(chip,j);
        if(['loading','verifying','paused'].includes(status)){
          const ring=document.createElement('span');
          ring.className='photo-progress';
          ring.setAttribute('role','progressbar');
          ring.setAttribute('aria-label',(status==='loading'?'Загрузка ':'Проверка ')+(video?'видео':'фото'));
          ring.setAttribute('aria-valuenow',j.progress);
          ring.style.setProperty('--sent',j.progress+'%');
          btn.prepend(ring);
        }
      }
    }else{
      chip.classList.add('file-chip');
      chip.title=fileLabel(f.name);
      chip.innerHTML=fileDetails(chip.title,f.size);
      btn.setAttribute('aria-label','Remove attachment '+chip.title);
      btn.innerHTML=SVG_('<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6m0-6-6 6"/>');
    }
    btn.onclick=()=>{
      if(generation!==epoch||draftFiles[i]!==f)return;
      cancelWait('черновик изменён');
      forgetPhoto(f);removeDraftFile(i);
      renderChips();updateSendState();
      showSendError(batchError(draftFiles),true);
    };
    chip.append(btn);
    if(old)old.replaceWith(chip);else box.append(chip);
  }
  while(box.childElementCount>draftFiles.length)box.lastElementChild.remove();
  box.scrollLeft=left;
}
