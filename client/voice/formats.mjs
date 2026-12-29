export { recordingFormats, recorderMatches };

// Bare audio/mp4 does not imply AAC. Some recorders put Opus into
// that container, while our paired upload accepts Opus only in WebM.
function recordingFormats(Recorder,direct){
  const aac='audio/mp4;codecs=mp4a.40.2',opus='audio/webm;codecs=opus';
  const types=direct?['audio/ogg;codecs=opus',opus,'audio/webm',aac,'audio/mp4']
                    :[aac,opus,'audio/mp4','audio/webm'];
  if(!Recorder.isTypeSupported)return ['audio/mp4'];
  return types.filter(t=>Recorder.isTypeSupported(t));
}
function recorderMatches(requested,reported){
  if(!reported)return true;
  const [container,...params]=reported.toLowerCase().split(';').map(s=>s.trim());
  if(container!==requested.split(';')[0])return false;
  const codec=params.find(p=>p.startsWith('codecs='))?.slice(7).replaceAll('"','');
  if(!codec)return true;
  return container==='audio/mp4'?/^mp4a(?:\.\d+)*$/.test(codec):codec==='opus';
}
