# 05 — Web owner dialog (0.22.67)

## What gets sent

An ordinary message is the textarea string, including tabs, indentation and
trailing newlines. Browser multipart CRLF becomes LF. Web gives the local
CLI a private temporary file, not a prompt in argv. Only explicit uploads
add lines: the core copies them for the recipient and appends their paths in
selection order. An empty caption sends only those paths. The right-hand
row shows the original input and Web attachment handles, not spool paths.
The optional legacy framing setting is not used for native input.

The browser talks only to Web or its authenticated gateway. No kernel socket,
credential, host token, native identifier or transcript locator goes to it.
A stored right-hand message can carry `mode: native | iap`. IAP delivery
is marked; old rows need no migration. Explicit IAP messages, including
files and initiatives, still arrive through stdin. Telegram is unchanged.

- Use the slash menu or type a command. Bare `/stop` interrupts all live
  runtimes of that peer, not its lifecycle. Direct Web also accepts
  `/interrupt`; the gateway suggests `/stop` instead. A word in prose is text.
  `/new` and `/compact` target the dialogue runtime. A changed runtime selection
  dismisses an outstanding confirmation without clearing the draft.
- Alias expansion checks the selected revision. An argument retains its
  whitespace after the single separator. An exact command wins over a longer
  prefix suggestion. Failed checks are not retried as ordinary input.
- On compatible clients (`literalInput:1` direct, `gateDialog:1` behind Gate),
  unambiguous slash text like `// comment` uses `X-Web-Literal: 1` on JSON
  `{peer,message}` with `X-Chat-ID`. No control confirmation, alias header
  or topic is compatible with this path. A file caption is never a command.
- On a proven pre-input refusal after terminal helper inspection, Web
  restores the draft. Wait for work and queues to drain; in Codex use
  `/exit`, wait for it to close, then locally run `iapeer attach <peer> codex`
  to reattach to the parent. Web will not retry the submission.

## Evidence, history and recovery

The process runs from the registered natural owner's cwd. The read-only
`iapeer submission --protocol --binary-only --dialog` probe must return
version 2, ready false and dialog 1. The exact older response without
dialog selects the previous IAP path (0.4.191). Do not probe by sending.
A compatible core selects the route before input. Only an explicit
unsupported offer for Claude/OpenCode permits one runtime-pinned IAP send;
only a fenced legacy Codex offer permits one matching `dialog legacy`.
An already-running older Codex stays in that mode until a normal restart.
No automatic session reset, synthetic owner prompt or second route.

The UUIDv4 is claimed before submission. A delivered native receipt proves
its own input and supplies the actual item time for the session boundary.
Pending, queued, review, unknown id or unreadable output never imply delivery.
A new Web input is never a retry of a pending one. Status reads coalesce;
an input event requests a status check but does not confer acceptance.
Short bounded background checks also cover lost responses and recent
unconfirmed sends after a restart. Older unknowns can be checked explicitly.

The core emits complete public commentary and finals from proved parent
intervals, not reasoning, child sessions, service assessments, partial
tokens or mirrored activity rows. Repeated words on distinct items stay
distinct. Activity can be off. Backfill uses an opaque cursor scoped to a
peer's journal and a durable key per peer/root/turn/item. A gap reported
by the core is counted, not filled with guesses. No imported message needs
a second send or an activity subscription. Historical catch-up updates
the ledger, not past notification banners. Legacy chat history, including
its previous activity display rules, remains readable.

When a bounded activity tail begins inside a service turn, Web checks
the nearest service claim for that exact epoch against the original
UserMessage on the pinned file before reading any steps. The claim alone
is not enough. A new user input (including Web steering within the same
turn) or a new task ends that suppression.

## Notifications

Tap the peer name in chat. On a subscribed device, replies are on by
default. Turn them off here without deleting history or changing preview
consent. Visiting that chat suppresses its banners on that subscription
while it is visible, even above the bottom. Presence is short-lived
(4 s refresh, 12 s expiry); losing contact can let a banner through.
No access, subscription or visibility request is a prerequisite to chat.

Direct Web uses POST `/api/push/{device,mute,view,resolve}`; Gate maintains
its own authenticated key/mute/view/resolve routes. Presence is tab-scoped
and ordered. A notification click resolves an opaque, single-use locator
to an authorized peer and message, not to a transcript or login. Expiry,
restart, missing history or a different subscription cannot grant access.
Direct locators expire after at most 24 h or process restart. Neither
service promises OS delivery, historical banners or cancellation of an
already submitted notification.

## Operator transition

1. Preserve the matched old core, gateway and Web artifacts, configuration,
   grants, subscription keys and private runtime state. Drain in-flight
   requests. Do not delete or rewind the receipts, cursors or history.
2. Follow the core's managed-host migration instructions. Keep one Web
   process for the registered owner. With external ingress paused, install
   the verified Web package using [Quickstart](02-quickstart.md), restart
   the Web router through iapeer, and use a compatible gateway and worker.
   Do not change the loopback bind, open a second listener, or expose the
   private push socket. Reopen old tabs to negotiate new capabilities.
3. Verify the owner, version, read-only probe, history and private feed,
   and the authenticated gateway before restoring ingress. Use isolated
   fixtures for delivery checks; a real send is not a health probe.
4. For rollback pause ingress, drain, restore the previous matched Web
   and gateway using their verified artifacts and original configuration.
   If rolling back core too, use its drain/host procedure, not a binary
   swap under a running host. Keep the ledgers, restart normally and
   reload clients. Verify the previous IAP path and subscription grants.
   The previous Web does not import native replies. Do not replay POSTs.

Development checks: `bun run typecheck`, `bun test`, the Playwright
fixtures `dialog-commands.mjs`, `dialog-markdown.mjs`, `peer-notifications.mjs`
and `runtime-limits.mjs` under tests, plus the isolated integration
`python3 -B tests/dialog-assessment.py` with its documented prerequisites.
