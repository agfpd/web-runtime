import { addFiles } from '../composer/input.js';
import { selectedPeer } from '../navigation/select.js';
import { $, chatEl } from '../ui/dom.js';

let dragDepth=0;
chatEl.addEventListener('dragenter', e => {
  if (!selectedPeer || !e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  e.preventDefault(); dragDepth++;
  $('dropOverlay').style.display = 'flex';
});
chatEl.addEventListener('dragover', e => { e.preventDefault(); });
chatEl.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('dropOverlay').style.display = 'none';
});
chatEl.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0;
  $('dropOverlay').style.display = 'none';
  if (selectedPeer && e.dataTransfer) addFiles(e.dataTransfer.files);
});
