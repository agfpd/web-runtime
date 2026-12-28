'use strict';
const state = {
  meta: null,
  peers: [],                    // fleet snapshot rows
  messages: [],                 // ConsoleMessage[] sorted by id
  msgIds: new Set(),
  previews:new Map(),
  selected: null,               // personality
  unread: Object.create(null),
  filter: '',

  pendingFiles: [],             // File[] queued in the composer
  commands: { control: [], aliases: [] }, // for the selected peer
  historyLoaded: Object.create(null),     // peer -> true once fetched
  heads:new Map(), streamEpoch:0, recovery:new Map(), localScopes:new Map(),
  historyLoading: Object.create(null),
  historyLoadError: Object.create(null),
  noOlder: Object.create(null),           // peer -> true when history exhausted
  noOlderTurns: Object.create(null),
  olderBefore: Object.create(null),       // independent cursors, never derived from SSE/prefetch
  olderTurnsBefore: Object.create(null),
  olderTurnsBeforeId: Object.create(null),
  loadingOlder: Object.create(null),      // per-peer: switching chat cannot strand a request
  historyError: Object.create(null),
  slashIndex: 0,
  activitySummary: Object.create(null),   // peer -> {busy, tool, label, since}
  lastMsgId: 0,                           // newest message id seen (SSE replay anchor)
  pending: [],                            // оптимистично отрисованные свои сообщения
  sessionStarts: Object.create(null),     // peer -> [начала сессий, новейшая первой]
  cutoff: Object.create(null),            // peer -> граница сессионного вида (ms) | null
  showAll: Object.create(null),           // peer -> владелец раскрыл раннее
  turns: Object.create(null),             // peer -> [ходы работы; часть ленты, не DOM]
  notices: [],                            // доска ядра: пиры, онемевшие от ошибок API
  ntcOpen: Object.create(null),           // id -> раскрыто полное тело
  ntcSeen: Object.create(null),           // ключ -> уже показывали (для пульса нового)
  ntcDismissed: {},                       // ключ -> {count,lastMs}: «видел» переживает reload
  approvals: [],                          // очередь брокера ядра (не наша истина)
  apvOpen: Object.create(null),           // id -> раскрыто полное действие
  apvReason: Object.create(null),         // id -> причина отказа (черновик)
  apvNote: Object.create(null),           // id -> заметка о неудачном решении
};
const $ = id => document.getElementById(id);
