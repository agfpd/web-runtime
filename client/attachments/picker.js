function makePicker(){
  $('fileInput')?.remove();
  const picker=document.createElement('input'),peer=state.selected,epoch=generation;
  Object.assign(picker,{id:'fileInput',type:'file',hidden:true,multiple:true,accept:feature('files')?'':'image/jpeg,image/png'});
  const editing=document.activeElement===$('input');
  function returned(){
    if(editing&&document.activeElement!==$('input')&&peer===state.selected&&generation===epoch&&$('fileInput')===picker)
      reserveAccessory();
    scheduleViewport();
  }
  picker.oncancel=()=>{returned();window.gateHealth('picker','cancel',0)};
  picker.onchange=()=>{
    returned();
    window.gateHealth('picker','change',0);
    const batch=Array.from(picker.files);picker.value='';
    if($('fileInput')===picker)prepareFiles(batch,peer,epoch);
  };
  $('composerWrap').append(picker);
  return picker;
}
$('attachBtn').onclick=()=>{
  hideMenu();
  window.gateHealth('picker','open',0);
  // Let iOS handle its own keyboard while presenting the native sheet.
  // Neither force dismissal in the picker gesture nor refocus on return.
  if(!document.documentElement.classList.contains('ios'))$('input').blur();
  makePicker().click();
};
