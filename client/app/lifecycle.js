import { meta } from '../connection/profile.js';
import { connectFleetEvents, connectStream, stopStreams } from '../connection/streams.js';
import { connectActivitySummary, isSummarySource, stopActivitySummary } from '../fleet/activity.js';
import { loadSnapshot } from '../fleet/snapshot.js';
import { selectedPeer } from '../navigation/select.js';
import { receiptScope } from '../receipts/vault.js';
import { connectActivity, disconnectActivity } from '../turns/stream.js';

// The separate access overlay can pause/reopen transports and verify the
// active scope. It has no reason to retain a profile or an EventSource.
const consoleLifecycle=Object.freeze({
  get family(){return meta?.sessionFamily},
  get scope(){return receiptScope},
  get peer(){return selectedPeer},
  isSummarySource,
  stop(){
    stopStreams();
    stopActivitySummary();
    disconnectActivity();
  },
  reconnect(){
    loadSnapshot();
    connectStream();
    connectFleetEvents();
    connectActivitySummary();
    if(selectedPeer)connectActivity(selectedPeer);
  },
});
