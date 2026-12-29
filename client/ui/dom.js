export { $, chatEl, chatLog, composerWrap, installedApp, phoneLayout, touchScreen };

// Stable nodes shared by input, scrolling, the viewport and the delivery UI.
const $ = id => document.getElementById(id);
const chatEl = $('chat');
const chatLog = $('log');
const composerWrap = $('composerWrap');
const touchScreen = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;
const phoneLayout=matchMedia('(max-width:720px),(max-width:1024px) and (max-height:540px) and (pointer:coarse)');
function installedApp(){
  return navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
}
