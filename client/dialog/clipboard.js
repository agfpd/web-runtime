import { gateLocked } from '../connection/gate.js';
import { readGeneration } from '../connection/transport.js';
import { selectedPeer } from '../navigation/select.js';
import { $ } from '../ui/dom.js';

for(const surface of [$('log'),$('docContent')])surface.addEventListener('click',async event=>{
  const button=event.target.closest('.md-code .md-copy');
  if(!button||!event.isTrusted||gateLocked()||button.dataset.copying)return;
  const code=button.closest('.md-code').querySelector('pre code'),label=button.querySelector('span');
  const scope=readGeneration,peer=selectedPeer;
  const current=()=>button.isConnected&&!gateLocked()&&scope===readGeneration&&peer===selectedPeer;
  button.dataset.copying='1';
  try{
    await navigator.clipboard.writeText(code.textContent);
    if(current())label.textContent='Скопировано';
  }catch{
    if(!current())return;
    const selection=getSelection();
    if(selection?.isCollapsed)selection.selectAllChildren(code);
    label.textContent=selection?.containsNode(code,true)&&String(selection)===code.textContent?'Код выделен':'Выделите код';
  }finally{
    setTimeout(()=>{label.textContent='Копировать';delete button.dataset.copying},1800);
  }
});
// END DIALOG MARKDOWN
