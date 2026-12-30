# 04 — HTTP surface

Everything is served on `http://127.0.0.1:<port>` by `web-runtime run`. The bundled
single-page client at `/` is the reference consumer; the API is plain JSON + SSE.

| Path | Method | Purpose |
|---|---|---|
| `/` | GET | the console client (self-contained HTML, no external assets) |
| `/api/meta` | GET | owner, runtime, version, daemon information and negotiated client capabilities |
| `/api/health` | GET | fleet discovery verdict (`{ ok, fleet: { base, version } \| null }`) |
| `/api/messages` | GET | durable history; `?peer=&limit=&before=<id>` (scroll-up pagination) |
| `/api/turns` | GET | completed turns; `?peer=&limit=&before=<startedAt>&beforeId=<id>` |
| `/api/stream` | GET | SSE: every recorded message as `event: message` |
| `/api/send` | POST | JSON `{ peer, message, topic? }` **or** multipart (`peer`, `message`, `topic?`, `files`×N) → deliver from the owner's web identity; slash commands intercepted (below) |
| `/api/photo-part`, `/api/photo-check`, `/api/photo-cancel` | POST | Temporary photo bytes, readiness or discard; no message, history, inbox or peer delivery |
| `/api/file/<msgId>/<idx>` | GET | download a RECORDED attachment; `?download=1` forces attachment disposition |
| `/api/owner-file/<peer>/<msgId>/<idx>/<token>` | GET | verified original, size hint (`?size=1`), PNG tile (`?thumb=1`), larger preview (`?preview=1`) or fallback PDF page (`?page=N`) |
| `/pdf-display.js`, `/pdf-worker.mjs` | GET | pinned local PDF.js modules, no query or Range |
| `/api/peer/<p>/commands` | GET | composer menu: `{ control:[{name,hint}], aliases:[{name,preview}], activity }` |
| `/api/peer/<p>/command` | POST | `{ command }` → daemon control verb via Fleet API |
| `/api/activity?peer=<p>` | GET | SSE: live turn events for one peer (replays the current turn on connect) |
| `/api/activity/summary` | GET | SSE: busy-peers summary for the panel (peer, busy; optional runtime, since, tool; no arguments) |
| `/api/avatar/<peer>` | GET | no-store JPEG from the local Telegram cache, or 404 |
| `/api/codex-limits?peer=<p>` | GET | legacy `{peer,windows}` for live Codex only, same source as below |
| `/api/runtime-limits?peer=<p>` | GET | private, no-store; `{peer,codex,claude,models?}`, two arrays of unexpired windows and optional live model/effort by runtime. No session or account identifiers. |
| `/api/detail-mode` | GET, POST | read revision or explicitly change the owner-wide Standard / Detailed preference |
| `/api/current-tool` | POST | Detailed only: peer + current revision → active tool, since and a bounded label |
| `/api/tool-detail` | POST | Detailed only: peer + turnId + detailId + revision → scoped detail or an explicit unavailable reason |
| `/api/voice/health` | GET | voice provider discovery verdict |
| `/api/voice/tts` | POST | `{ text, lang?, voice? }` → Ogg/Opus bytes (voice-connect `/v1/audio/speech`) |
| `/api/voice/stt` | POST | multipart `file` → `{ ok, text }` (voice-connect `/v1/audio/transcriptions`) |
| `/api/approvals` | GET | pending approval queue (pass-through of daemon `GET /fleet/v1/approvals`) |
| `/api/approvals/<id>` | GET | one request incl. the full verbatim `content` |
| `/api/approvals/<id>/(approve\|deny)` | POST | `{reason?}` → the owner's decision, stamped with the console as approver |
| `/api/fleet/snapshot` | GET | daemon `GET /fleet/v1/snapshot` with assessment activity filtered for the owner panel |
| `/api/fleet/events` | GET | SSE pass-through of daemon `GET /fleet/v1/events?replay=N` |
| `/api/notices` | GET | owner notices; delivery incidents reduced to safe aggregates |
| `/api/notices/<id>` | GET | one owner notice; same delivery projection |
| `/api/push/key` | GET | Web Push public key (never the private key) |
| `/api/push/subscribe` | POST | save a browser push subscription |
| `/api/push/unsubscribe` | POST | remove a browser push subscription |

## History pagination

`/api/messages` returns `{messages, hasOlder}` and `/api/turns` returns
`{turns, hasOlder}`, oldest first. `scope=sessions&peer=<peer>` restricts the initial
view to the latest two sessions; an empty session view may still have older rows.
Follow `hasOlder`, not the page length or whether a page added new client rows:
SSE or prefetch may already have delivered some of them.

For messages, request the next page with `before=<first message id>` (exclusive).
For turns, send **both** `before=<first turn startedAt>` and URL-encoded
`beforeId=<first turn id>`; the ID breaks ties between simultaneous starts.
Without `beforeId`, `before` retains its strictly-earlier timestamp meaning.
Message pages cap at 1000 rows, turn pages at 500 (default 200); their cursors and
exhaustion flags are independent. Dropping `scope=sessions` with no cursor loads
the newest unrestricted page, useful when the session view was empty.

Starting in 0.22.62, the client requests earlier messages/turns in batches
of 250/50 only if `/api/meta` advertises both `olderMessagePage: 250` and
`olderTurnPage: 50`. With earlier gateways keep 1000/200. Initial scoped
pages remain 40/12. Gap repair can read up to 40 earlier pages of 50 after
the head without changing the user's independent cursors. A denied turns
request stops this repair until reopen; there is no fallback probe. A
denial on explicit earlier history disables that control until a fresh
document negotiates the sizes again. At exhaustion a quiet start marker
occupies the vacated control's height, only after requesting older rows.

Owner recovery controls override the daemon's busy-turn guard: `new` is sent with
`force:true`, including from the slash-command surface. `/stop` remains `interrupt`
across all live runtimes (not the daemon's persistent stop flag); it has no busy
guard. Other control verbs do not acquire a force override.

## Approvals (docs/17-approval)

The console is one more FACE of the daemon's approval broker — it does not own the
queue and deliberately keeps no copy of it. Consequences, all inherited from the core:

- **Cross-surface is free.** The broker is the single source of truth: a decision from
  any face (Telegram buttons, tray, CLI, this console) resolves the request
  everywhere. A double answer is therefore harmless — the second lands on a resolved
  id, the daemon refuses it, and the console reports "decided on another surface" and
  re-reads the queue. There is no local "double-answer lock" by design.
- **Fail-safe is the core's.** Every failure direction is deny; the broker
  default-denies after 300 s, so the console shows a live countdown.
- **Audit.** Decisions carry `via: "web"` (the surface) + `approver: "<owner> (web
  console)"` (who decided), so `approvals.log` attributes the source exactly:
  `via=web by="<owner> (web console)"`. The `via` body field is the form agreed with
  the core (iapeer ≥ 0.4.91 passes it through verbatim; a client that sends nothing
  gets an honest omission rather than a wrong default).
- **Live**: the `approval-request` / `approval-resolved` SSE kinds already arrive on
  `/api/fleet/events`; the client re-reads the queue on them (the event carries no
  `content` — the full action lives in the queue).
- Decision outcomes follow the same edge-proof rule as `/api/send`: `200 {ok:false,
  error}` instead of a 5xx.

## Activity stream (веха 2)

Web follows the peer's native transcript by byte offset: Claude project JSONL,
Codex rollout JSONL or the OpenCode journal under Fleet's `private_dir`.
Event kinds include `turn-start`, `tool`, `tool-result`, `thinking` (presence),
`text`, `tokens` (context occupancy) and `turn-end` (duration/steps/tokens).
Tool events describe actions and observed outcomes, **not** full arguments or
output. See the separate protected detail requests below. `/activity off`
removes the peer from the activity stream and panel summary. Pane freshness
can help discover a transcript; it cannot extend the panel's Codex work clock.

On a [managed dialog](05-dialog.md), the supervisor's pinned root intervals
take precedence for activity, history windows, previews, action replay and
quota. The following legacy rules only apply to non-managed sessions:
use the root CLI rollout, never a helper with the same cwd and session ID. Explicit
non-CLI sources are excluded. Legacy roots without source tags are supported.
Discovery uses the initial cwd and file modification time (resume can append
to an old session). If several recent roots compete and a supervisor PID
record exists, activity waits for a unique open root in its sole child,
checking process start tokens before and after asynchronous descriptor lookup.
Without a supervisor record, initial discovery still uses the newest eligible
root; unrelated CLI instances with identical cwd are not distinguishable by
metadata alone. An observed open turn stays on its reader. Native task
boundaries reset context and pending calls even within one poll.

Parent-owned Codex `SubAgentActivity` markers (start, interaction and
completion) stay in the existing `phase: helper` text vocabulary. Only a
short, validated direct task name from the parent item (e.g.
`/root/voice_limits` → `Voice limits`) can label the helper. Missing or
invalid names stay anonymous. A matching parent `collaboration` call in
the same turn and a completed lifecycle item share one row. Only an
unambiguous call ID match for `send_message` or `followup_task` identifies
the direction of an interaction. No argument, assignment, raw path, child
ID or nickname is used as a label. Unmatched calls and explicit failures
retain separate, body-free activity indicators.

Within an expanded work block, consecutive helper rows form a collapsed
group in source order. Another action or message ends the group. Completion
counts use each named helper's **last** observed event in that group, never
an earlier completion followed by a new assignment. Anonymous groups do not
infer a count. A completion may include counts of action types, only for a uniquely
matched helper file, matching parent, session, root turn and completed child
turn. This optional enrichment is bounded to one discovery pass, 16 files and
4 MiB per displayed batch. It projects no child content, identifiers, tool
detail capabilities or tokens. Existing durable history is not rewritten.

#### Work history and answers

Text steps in activity SSE and history can include an optional public
`phase`: `commentary`, `helper` or `final_answer`. No private reasoning
or other message carrier is rendered to derive this text. A later
`turn-end.finalSeq`, when present, is a positive safe integer pointing back
to a public unclassified text event of the same turn. For Codex this late
binding requires the same text in a public event, an assistant final-answer
record and a nonempty matching terminal result. For OpenCode the matching
assistant message must complete successfully with a stop. Claude uses
the explicit end-turn stop reason. Older unmarked speech is not promoted
based on position. Existing stored turns are not rewritten.

The client orders messages and individual steps **before** building work
blocks. A step uses its recorded `at` (milliseconds); legacy steps use the
turn start plus their index. Messages precede steps at equal times. A
message, another turn, public speech (including commentary and answers),
verified IAP, a native outbound receipt or a pending permission request breaks the run. Each contiguous
run folds independently at that position, initially closed. The owner
never needs to open a work block to see a reply, album or pending permission.
Helper summaries and unverified legacy inputs stay inside their work block.

Only the last work block carries the live indicator and elapsed turn time.
The clock uses the same runtime's summary `since`, otherwise the turn
start, not the age of the block or current command. If the last step is
still running its action labels the header. Work continuing after a public
reply gets a new live header, not a duplicate clock on earlier blocks.
On completion the last header shows the recorded whole-turn duration or
interruption; earlier blocks show their own action counts. Completed token
statistics, when known, are inside the last disclosure. Failed sends stay visible as failed receipts.

In legacy activity, delivery only suppresses a repeated final or accepted owner-Web preview in
the display; every real message, attachment and IAP receipt is retained.
Without a common delivery ID, the comparison is conservative: exact complete
non-placeholder text in a non-system incoming message from the same peer
(runtime must agree when known), before the next turn starts and less than
a minute from the step. The message must follow the turn's message anchor.
For an accepted receipt only, a later owner follow-up may have advanced
the anchor: both the delivery and the anchored outbound row must then
fall in this turn, in that order. Reconcile on either arrival order,
including SSE delivery after turn-end. Owner web input occupies the cause
position even when its envelope is omitted as a duplicate. A wall-clock-only
IAP stamp has no implied time zone: show local receipt time when known,
otherwise mark it unzoned.

The client groups adjacent completed actions from the same block, using
public categories, not arguments. A mixed local group can summarize file
inspection, changes and commands. Expanding restores the precise sequence
including script wrappers, not a guessed invocation tree. User input,
comments, receipts, unconfirmed outcomes and private title handles break
runs. An image view without a recorded outcome has a neutral heading, not
a claim of success. Explicit failures and unconfirmed edits keep their
warnings. Authorized signed titles can replace the generic heading;
commands and outputs still require their own disclosure. User-opened details and reading
position survive a turn finishing and overlapping history loads; closing
discards private detail DOM. Test with `tests/history-lab.mjs` and
`tests/history-reading.mjs` using synthetic journals and a local fake IAP.

The browser applies each activity event and replay sequence immediately.
It coalesces presentation of changes to the same turn at the next frame;
structural changes, explicit disclosure and revocation do not wait for that
frame. A folded block keeps ordered step data and its header, not hidden
cards. Collapsing it discards its private content without closing other
blocks in the same turn.
For local regression checks, use the same package path, Playwright Core
directory and engine (`wk` or `chrome`) as for the history lab:

```sh
node tests/history-bench.mjs "$pkg" "$pw" wk "$out" --optimized
node tests/history-anchor.mjs "$pkg" "$pw" wk
node tests/work-blocks.mjs "$pkg" "$pw" wk
node tests/helper-cards.mjs "$pkg" "$pw" wk "$out"
node tests/iap-cards.mjs "$pkg" "$pw" wk
node tests/runtime-limits.mjs "$pkg" "$pw" wk
node tests/slow-snapshot.mjs "$pkg" "$pw" wk
node tests/snapshot-recovery.mjs "$pkg" "$pw" wk
node tests/phone-navigation.mjs "$pkg" "$pw" wk
node tests/document-viewer.mjs "$pkg" "$pw" wk
swift tests/push-navigation.swift "$pkg"  # macOS system WKWebView
```

Omit `--optimized` for the 0.22.61 baseline. Compare multiple alternating
runs. The burst reports synchronous and deferred work, elapsed time through
forced layout and the following frame separately. The folded-history test
starts with an empty DOM. These are synthetic, direct-Web checks, not a
measurement of physical phone frame rate or gateway/network latency.

On iOS and iPadOS the system owns Back. The client neither translates
the chat nor tries to cancel the edge gesture. A notification can open
a chat without page interaction. If the directory has a predecessor,
WebKit's UI Back can then skip both the
scripted chat entry and the directory, even when history.back() works.
This also occurs when the receiving window reports browser mode.
For a resolved reply in either display mode, the app replaces the
scripted chat step with one joint session history step between two
static documents in a hidden, fully sandboxed iframe. Neither contains
scripts, links, locators or chat data. Traversing it restores the view
in the original page, keeping drafts and reading positions in memory.
A manual route from the directory discards the reply frame. If an
external launch already added a distinct, adjacent same-document step
above an intact directory, that step becomes the chat instead.

Some standalone launches have an opaque predecessor (such as
`about:blank`). For an installed launch with no referrer and only the
launch entry visible to the Navigation API, the list can use one
sandboxed step. An ordinary push navigation from another origin is
excluded even when it suppressed the referrer. A hidden predecessor is
not proof of a blank page. Back is finite: no re-push or automatic Forward
on traversal. Only a new selection or resolved notification can renew a
consumed position, pruning the old Forward branch. If WebKit reuses
the directory's key for an external fragment, the chat needs its own
top-level key: adding a child there can turn a subsequent viewer Back
into a navigation to `about:srcdoc`. Drafts and attachments never enter
history. Browser tabs do not get a directory step.

An external fragment and a worker handoff can arrive in either order.
The duplicate must not resolve again or override a more recent choice.
If WebKit already committed that fragment, remove
only the extra step immediately above the still-active screen. Verify
the trusted URL transition, both same-document entries, the previous
key and its recorded index; key equality alone is not enough. Without
the Navigation API, only remove an extra fragment if the reply frame
still owns the displayed chat and the trusted change from the root
grew history by exactly one with a null state.

The Swift check uses WKWebView.goBack() with no preceding touch and
requires a usable list, re-entry and another Back. It also launches
successive fragments from outside the page, checks both native traversal
and closing the photo viewer, and checks the native item's URL as well
as the live DOM, resolve counts and stack depth. Use `--before` only
to diagnose skipping in an older build. This is not a physical iPhone.
Other installed clients retain the edge fallback. If history changes while the gateway
protects the page, the client reconciles only the current same-document
position when that session regains access (including authorized local
sessions). It does not repeat the traversal or reopen confirmations.
`phone-navigation.mjs` combines synthetic drags with real browser history
entries and simulated access transitions, not the iOS compositor.

Direct native shell calls to `iapeer self-fresh` are session maintenance, not
activity steps. The console hides the call and its paired result before SSE and
turn storage. It matches the structured command of the native shell tool, not
its description, output, or neighboring text. Commands that quote `self-fresh`,
MCP tools, wrappers, and compound shell commands remain visible. This does not
remove steps already persisted by an older Web runtime.

Run the isolated native Activity A/B (macOS, installed iapeer dependencies and
native CLI clients):

```sh
python3 scripts/proof-continuation-activity.py "$HOME/Projects/iapeer" "/tmp/web-activity-proof-$(date +%s)"
```

The harness compares Web `4875764` with this checkout against a disposable
core `f0e76e7`. A refused park produces a real native tool result without
retiring the old session; the probe also executes an ordinary shell command,
a successful continuation, and a real follow-up IAP quoting `self-fresh`.
It checks SSE and stored turns, not just parsing. The model endpoint is
loopback-only; this does not exercise browser rendering or Cloudflare Access.

## Voice (веха 3)

Provider discovery: `<IAPEER_ROOT>/voice-provider.json` (voice-connect registration
slot); `WEB_RUNTIME_VOICE_ENDPOINT` overrides. No provider → 503; the direct
console also hides the mic and speaker if provider discovery fails.
In the paired app, request MP4/AAC or WebM/Opus explicitly before falling
back to container-only support. Record for up to 2 minutes or 8 MiB. Tap
the microphone to begin, then the check mark to transcribe and send.
The provider must return HTTP 200 with a JSON transcript (`{"text":"…"}`)
or plain text. The peer receives one ordinary `🎤 [voice] <text>` reply,
including the selected quote if present, never the recording or a typed
draft. Leaving the chat or hiding the app during capture or transcription
cancels the operation. Failure does not submit a message, attach audio
or retry. After submission, normal message receipt rules apply. TTS returns
`.ogg`/Opus (sync facade, text ≤ `WEB_RUNTIME_TTS_LIMIT`, default 2000).

## History

History is DURABLE: a JSONL append log at
`<IAPEER_ROOT>/runtimes/web/history/messages.jsonl` (0600/0700, size-rotated with one
predecessor kept, tail loaded on boot — ids continue across restarts). The in-memory
ring backs SSE fan-out; queries go to the store.

For Claude, Codex, and OpenCode, iapeer frames a `self-fresh --message` native input with
`[iapeer continuation v1 id=<UUID>]` as its first line, followed by LF and the
note. Web excludes that input from inbound IAP bubbles and activity events even
if the note quotes a complete IAP envelope. The native turn and its assistant
output are not suppressed. A marker quoted inside an ordinary IAP delivery
does not hide it. This requires a core that emits the v1 header; web does not
infer the type from old trailing markers or rewrite already persisted turns.

## Attachments

Photo preparation is local and serial. The client checks a bounded header
before decoding. JPEG and natively supported HEIC stills (up to 52 MP,
12,000 px per side) become oriented JPEGs of at most 8 MP and 3,200 px
per side. PNG retains transparency and the 16 MP / 8,192 px limits. Only
re-encoded pixels enter staging, never the source or its camera metadata.
Unsupported images block sending until removed; the caption stays editable. Videos are staged as originals.
Draft previews use local pixels only; decoding failure does not transcode a video.
Documents stay local until submission. Text edits do not upload another photo.
Send during staging arms **one** submission of the visible draft for the same
recipient, selection, family, text and files. This wait is in memory, cancellable,
and cannot dispatch from a hidden page. Editing, changing chats, interrupted
access, upload failure or the 30-minute deadline disarms it. Retrying an upload
does not repeat a send. An uncertain commit requires receipt reconciliation.

While a send or commit still lacks confirmation, the selected visible
chat can probe `/api/send-status` once after 2.2 seconds. Staging does
not start this timer. An uncertain result joins any outstanding check;
if needed, a second check waits for the first to finish and runs no
earlier than five seconds after uncertainty began. Reopening a chat or
resuming access can start a fresh check, not resume a previous admission.
Only a matching outgoing history record resolves the message row. No
receipt check repeats a send or commit.

The direct server and Gate each implement staging independently. A 512 KiB
part carries an offset, total length, SHA-256, random photo UUID, peer and
scope (ephemeral per-tab UUID on trusted direct, authenticated session family
at Gate). Acknowledgment returns the next offset. Check and cancel use the
same tuple without offset and JSON `{}`. No download endpoint. RAM only:
40 items and 50 MiB total, 30 minutes after the last new part. Direct
checks expiry on access and sweeps every 15 s. Removal cancels best-effort;
expiry covers a closed or offline client. A restart loses temporary bytes.
Each upload attempt allows two consecutive retries and eight in total.
Only a strictly higher confirmed offset resets the consecutive count,
including progress proved by a check after a lost acknowledgement.

After explicit send, ordered multipart files can contain single-use
`.stage-<uuid>.jpg`, `.png` or `.video-<name>` markers (one ASCII `1`). Direct uses `stagePeer`
instead of `peer` and a tab scope header; Gate resolves references before
forwarding normal multipart. Old servers must not deliver a placeholder.
A missing reference (410) restores the draft, never resubmits the message.
Old direct browser tabs cannot distinguish a cleaned image from a chosen
original: reject image batches with an editable receipt, not a silent conversion.
Use a fresh tab, preserving unsent drafts first.

### Document reader

Document cards show a basename, type, and size where available. Local files
can be removed individually before sending. Only visible remote cards request
`?size=1` with the same grant and headers as a download. This returns an empty
200 (Content-Length: 0) and a single `X-File-Size` (canonical decimal bytes,
1–52428800) from the checked file descriptor. It does not read or hash the
payload. This display hint never substitutes for verifying the full original.

Tapping a granted TXT, MD, Markdown or PDF file opens a reader over the
current chat. Close or one Back returns to the same chat. The history step
is taken on tap, before any network read, including in a chat opened by a
notification. The draft and reading position stay in the original page.
Closing the reader, suspending access or revoking previews discards the
reader contents. There is no document cache or file reference in history.

Text is read from the original as UTF-8. Short reports use the chat's
escaped Markdown with a source toggle. Longer or complex files display as
plain text, up to the first MiB with a notice when truncated. Saving always
uses the complete original. In an installed Apple app, Save offers the
system share sheet (Save to Files); cancelling does not start a download.
When file sharing is unavailable, a separate tap allows a browser download.
Opening a PDF reads the verified original once into memory. It does not
start a browser download. Save reuses those bytes in a fresh user gesture.
The reader draws a small window of pages, including adjacent pages, in a
continuous scroll surface. Pinch or double tap to zoom. A selection layer
is provided where text can be extracted; there is no OCR.

The gateway must pin and serve the two packaged PDF.js assets to an
authenticated session as `text/javascript` (no-store, nosniff, CSP
`default-src 'none'; connect-src 'none'`). The page loads the display
module on demand with integrity; add that exact SHA-256 to script-src,
not a broad origin. The worker uses worker-src 'self'. See vendor/pdfjs
for provenance. No document URL, scripting, form controls or external
resources are passed to a viewer.

If the local PDF engine cannot open a document, the same scrolling surface
can use a matching gateway and a macOS host supporting the sandboxed
system decoder. The exact query `?page=N` accepts 1–99999 in
canonical decimal. Web verifies the same grant and SHA-256 as for the
original, checks the PDF suffix and signature and passes bytes on stdin
to a separate, time-limited CoreGraphics renderer. It returns just one PNG
(up to 2048 px, 20 MiB), with the preview headers below plus
`X-PDF-Pages` (total pages, at least N and at most 99999). The gateway
must validate the count and PNG. No embedded PDF, active links or form
controls. Encrypted files, missing host support and render errors leave
Save available. Page requests share the album decoder and transfer limits.

### Album tiles and originals

For messages with `files`, each index has a separate opaque, process-local
grant bound to its owner, peer, recorded message and verified content.
Both directions use the same `/api/owner-file/…` grant for all three GETs:

| Exact query | Photo | Video |
|---|---|---|
| `?thumb=1` | PNG up to 640 px | PNG poster up to 512 px |
| `?preview=1` | PNG up to 2048 px | PNG poster up to 640 px |
| none | original | original |

Web requires a matching `X-Iapeer-Peer`. On the protected path the browser
sends `X-Owner: 1` and its current `X-Session-Family` instead; Gate checks
the session and allowed peer and sets the upstream peer header. Neither
range requests nor combined or repeated query parameters are supported.
Both preview sizes share one decoder slot and the two-transfer limit.
The response is a newly encoded PNG (`X-Photo-Preview: png`, octet-stream,
attachment, private, no-store) or an error, **never** the original.

The browser uses small tiles only with `mediaThumb: 1` in `/api/meta`
and, behind Gate, `ownerFeatures.mediaThumb: 1`. Without negotiation it
uses the previous preview URLs. A denied tile does not trigger a downgrade
or an automatic original fetch. A fresh page negotiates again. Tapping a
photo can replace the tile in the viewer with a larger preview; closing
the viewer aborts that request and releases its temporary URL. Playback
loads only the tapped video; seeking uses the local Blob.

Within the single owner-file preview queue, a tile in the visible portion
of the log takes priority over an unknown file or a tile outside it.
Recognized documents are not probed for thumbnails. A temporary
network failure, 408, 429 or 5xx on a negotiated thumbnail allows one
retry after 1.2 seconds, then at most one on connectivity or access
recovery under the same grant. Invalid content, denial and revocation do
not qualify. An online event alone never grants access. See
`tests/incoming-priority.mjs` and `tests/receipt-progress.test.ts`.

A single photo in the chat uses its own aspect ratio, up to 46% of the
layout viewport height or 400 CSS pixels, whichever is smaller. Captions
can run wider than portraits. The local cover and verified PNG dimensions
reserve space independently of lazy decoding. This does not change album
crops, video slots, viewer resolution or downloads.

Gate's separate outgoing `photos` projection uses same-origin image URLs:
`/api/photo/<peer>/<chatId>/<idx>/<id>?thumb=1` for a negotiated tile,
the same URL without the query for the viewer. Gate checks the session,
peer and photo reference itself. This is not Web's owner-file PNG API.

On macOS, local ImageIO accepts single-frame JPEG/PNG up to 16 MiB and
32 MP, with a shared 5 MP preview target per message. A local FFmpeg 8+
can extract one oriented video frame for MP4/M4V/MOV or WebM up to
50 MiB. The video input must match both
signature and extension. The decoder receives a seekable anonymous copy of
the hash-checked snapshot, not a filename, URL or inherited credentials.
Only fd input, a fixed demuxer and selected codecs are enabled; external tracks
are not enabled. Decoding has a 6.5 s deadline, a 16 Mi-pixel input limit,
and a 2 MiB output limit. Only pixel chunks survive. Unsupported formats,
missing decoder or timeouts leave the original available on demand.
Run `node tests/media-thumb.mjs "$pkg" "$pw" "$chrome"` with FFmpeg
and a Chrome executable path to check both browser engines on synthetic media.
For single-photo geometry and viewport changes, run
`node tests/single-photo.mjs "$pkg" "$pw" wk` and repeat with `chrome`.

- **Browser → peer**: multipart `files` are persisted into
  `<IAPEER_ROOT>/runtimes/web/inbox/YYYY-MM/` (0600, sanitized basename) and delivered
  as `iapeer send --attachment <abs>` (≤ 20 files, per-file cap
  `WEB_RUNTIME_MAX_UPLOAD_MB`, default 50 MB).
- **Peer → browser**: envelope `<attachments>` paths are recorded on the message;
  direct clients also support legacy `/api/file/<msgId>/<idx>` attachments.
- **Native Codex outputs**: a standalone `:codex-file-citation` paragraph with
  `purpose="output"` can produce a normal `files` grant on a proved final answer.
  The server matches the supervisor thread to the author's registered working
  directory. Only publishable documents and images under its dedicated `output/`
  tree qualify. Keep secrets, scratch data and shared directories outside it.
  Links, unsafe names, later changes and unrecognized formats are not imported.
  At most 20 files and 50 MiB total are captured per answer. Original bytes are
  snapshotted under the private history directory and checked by digest on read.
  There is no path parameter or legacy attachment slot for this feature.
  Missing or rejected items project as basename-only `unavailableFiles`.
  On upgrade, `outputPending` can temporarily mark a row awaiting independent
  replay of its original speech event. Re-read that same row via the ordinary
  history cursor; there is no repeat delivery or notification. User text, IAP
  text, commentary, code examples and source citations never authorize a file.
- **Allowlist invariant**: `/api/file` serves ONLY paths recorded inside console
  messages — there is deliberately no free-form path parameter; the console must never
  become an arbitrary file-read oracle. Inline `content-type` is limited to a media
  whitelist (images/audio/video/pdf/plain text); everything else — including svg/html —
  is `application/octet-stream` + attachment disposition + `nosniff`, so an uploaded
  file can never execute in the console origin.

## Slash commands (`POST /api/send`, pure-text messages starting with `/`)

- Control (bare): `/new` `/compact` `/stop`→`interrupt` (telegram parity) `/wake`
  `/refresh` `/interrupt` `/start` — routed to daemon
  `POST /fleet/v1/peers/<p>/<verb>`, NEVER delivered as chat text. The verdict is
  recorded as a `kind:"system"` message. `/stop` and `/interrupt` are sent WITHOUT
  `runtime` — the core (0.4.130+) interrupts every live endpoint of the peer in
  parallel and the verdict lists them (`/stop (interrupt) — ok: claude, opencode`;
  refusals as `; not stopped: <rt> (<error>)`). Other control verbs carry the
  dialogue's `runtime`.
- `/activity [on|off|status]` — console-level per-peer toggle persisted in
  `<IAPEER_ROOT>/runtimes/web/settings.json` (the activity engine reads it).
- `/alias_*` — the peer's own `expansion.aliases` (re-read from its peer-profile per
  message, registry → cwd); expanded server-side, delivered as a normal message; typed
  trailing text is appended as a new paragraph.
- Any other `/token` is delivered VERBATIM (agents have their own slash surfaces).

## ConsoleMessage

```json
{
  "id": 42,
  "ts": "2026-07-15T00:00:00.000Z",
  "dir": "in",
  "peer": "boris",
  "kind": "system",
  "runtime": "claude",
  "intelligence": "artificial",
  "sentAt": "2026-07-15T02:59:59+03:00",
  "topic": "mvp-console",
  "text": "…",
  "attachments": ["/path/on/host.png"],
  "attachmentNames": ["host.png"]
}
```

- `dir: "in"` — a peer's envelope off stdin; `peer` is the sender.
- `dir: "out"` — a console-sent message; `peer` is the target. Recorded ONLY after the
  daemon confirmed delivery (a failed send returns 502 and records nothing).
- `kind: "system"` (optional) — a console-generated note (slash verdicts); never
  delivered to the peer.
- `attachmentNames` (optional) — human names parallel to `attachments` (uploads keep
  the original basename).

## Verdicts

- `POST /api/send` → `200 { ok: true, message }` | `200 { ok, command, message }`
  (slash command; `ok` mirrors the daemon verdict) | `400` (validation) |
  **`200 { ok: false, error }`** (honest delivery/upload failure, verbatim daemon
  reason). Clients MUST key on `body.ok`, never on the status code.
- **No user-facing outcome of `/api/send` is a 5xx — deliberately.** Two reasons:
  a stopped/unreachable peer is an *expected business outcome* of a well-formed
  request, not a gateway failure; and the body of a 5xx belongs to the edge — a
  fronting CDN (Cloudflare) replaces it with its own HTML error page, so the honest
  daemon reason never reaches the owner (observed live through the tunnel). Failures
  stay honest in the payload and are recorded in the structured log.
- Fleet proxies pass the daemon's own status through and degrade with `502 { error }`
  when the daemon is not discoverable — the panel shows the daemon as down rather
  than pretending. The client tolerates a non-JSON body there (edge page) by falling
  back to a generic message instead of rendering raw markup.

## SSE conventions

Both streams send `retry: 3000` and comment heartbeats (`: hb`) every 25 s; the fleet
pass-through preserves the daemon's own `id:`/`event:` framing (at-least-once, dedup
on the client per the fleet contract).

## Optional assessment v1 observation

The owner-only gate must precede the loopback listener. When
`<IAPEER_ROOT>/state/iapeer/assessment-v1/enabled.json` contains
`{"v":1,"enabled":true}`, one running Web bridge maintains
`ingress/web.json` under that directory. Enable before starting the bridge.
Disable is detected at the next heartbeat or input. There is no separate
observer service or network endpoint.

- POST send, STT, peer control and approval decisions count on arrival, not on
  successful routing. The bundled client supplies `X-Iapeer-Peer` for early
  attribution; it is an observation hint, **not** a routing or authentication
  input. Older clients provide peer attribution when the body becomes readable.
  Without a target only the global clock advances. GET, automatic refresh,
  push registration and playback do not count.
- UTC milliseconds only: `updatedMs`, `healthySinceMs`, `lastUserMs` and
  `byPeer` maxima. No message bodies. Heartbeats every 15 seconds; missing,
  unhealthy (zero start) or stale (>45 seconds) observation is not silence.
  A restart, gap or failed write starts a new observation interval. If storage
  cannot even invalidate the previous file the live check still vetoes use.
  A failed observation never rejects a send.
- A fresh file alone is insufficient. Immediately before wake and submit the
  core also challenges `web.sock` (Unix, mode 0600, full path <104 UTF-8 bytes).
  One JSON line `{"v":1,"nonce":"<lowercase UUID>"}` per connection returns
  the in-memory heartbeat fields plus that nonce. The probe stamps its own
  reply time, never refreshes the file or repairs health. Missing, invalid,
  timed out (1 s) or unhealthy live replies must veto assessment.
- An active record for the endpoint and native session covers wake before
  submit. Native user input beginning with the exact assessment v1 UUID frame
  and LF owns the hidden work thereafter; quoting the frame inside IAP does
  not. The activity reader filters before replay, summary and turn storage.
  The panel omits a hidden working claim, not process lifecycle or warnings.
  Fleet events remain diagnostic invalidations. Real approvals are not muted.
- Native replay is bounded by the transcript/journal tail. Attribution relies
  on retained input and parent/turn records; after a real input, unparented
  ambiguous output stays visible rather than swallowing the real reply.
  This does not rewrite previously stored turns or native logs.

## Delivery incidents

`notifier-undelivered` is distinct from an API error. The board, detail and
snapshot expose only the owner incident ID (`nu-` + lowercase UUID), kind,
audience, revision, recovery flag, timestamps and waiting/unknown/expired/
accepted counters. Optional `unclassified` is a subset of those counters,
not a fifth outcome. The separate `delivery-audit-gap` (gap UUID, revision
one) means records are incomplete; it has no counters or success/failure
verdict. It gets its own static card and never modifies an incident.
There is no raw task, error, model or peer description.
A recovery requires explicit confirmation and only accepted work. Expiry,
missing rows and transport errors are not recovery.

Fleet `notice-raised` is only an invalidation. The browser reads the board
on connect, after reconnect, on a hint and during normal polling. The bridge and the page each track the highest revision per ID independently
of HTTP completion order. The daemon remains authoritative for membership
and persistence across restarts. Dismissal applies to a revision, not future updates.
The bridge silently seeds existing IDs, then attempts at most one neutral
Web Push per newly observed open incident or audit gap. Revisions, including
recovery, do not push. The bridge claims the ID before sending in
`runtimes/web/notice-push.json` (IDs and retention times only, two days,
renewed daily while observed). Failure to persist suppresses the push,
not the board. No notice action sends a message or retries work.

The same stable-ID rules cover `monitor-silent` (`ms-` + UUID). Revision 1
reports a stale or unavailable iapeer-monitor log. Revision 2 confirms it
is updating again. The card shows static text, no delivery counts. Only a
newly observed alert can push; restoration and restarts are silent. The
source of both states is Doc via Fleet, never a local inference by Web.

## Owner directory and disclosure (0.22.27)

The list puts working peers first, then sorts by decreasing Fleet
`last_active_ms`, breaking ties by peer name. The same `peerWork` check
drives ordering, the working indicator, runtime and elapsed time. It needs
`busy: true` in the current activity summary. A missing, non-live or idle
runtime in a newer snapshot vetoes that claim. An awake process, recent
message or raw Fleet flag cannot create one. A summary stream error
clears the indicators. A known tool stays beside the working indicator;
the optional label comes from a separate Detailed request, never the SSE
payload.

Opening the Fleet stream and receiving events schedule a snapshot refresh
(700 ms coalescing window). A slow GET does not block display of its own
result: apply the first usable response immediately and share at most one
queued follow-up. A failure or the 12-second read deadline moves that work
to the normal bounded retry, not a parallel request. Suspension cancels
the active read, pending refresh and retry; a response from before
suspension cannot update the directory after access is restored.

For a live `working` runtime the daemon
marker in `logs/iapeer/turns.log` supplies the turn start if retained.
When no runtime reports `working`, Web can supplement an explicit live
Codex `unknown` (not idle or missing activity). This requires an open root
`task_started` more than ten minutes old and matching native activity
within the last ten minutes: a tool, paired result, token sample or public
text, not helper progress. The original start drives the clock. A terminal
or abort, stale evidence, assessment filtering or `/activity off` removes
the claim. Web reuses the open reader or follows a bounded cursor (16 MiB
initial tail) even without a chat subscriber. A tail missing the start
cannot prove the duration. No synthetic history turn is created.

Incoming counts are per-tab, not Telegram read receipts. After a fleet snapshot one asynchronous, no-store
GET /api/chat-previews (chatPreviews:1) projects up to 128 artificial peers.
Only ordinary messages within the initial 40 rows and last two sessions
qualify. Discovery runs in one worker (1.8 s timeout), not a request per
chat. Missing session evidence gives an empty preview. A newer live message
with previewSafe wins over an in-flight batch. Both paths cap at 160 Unicode
code points. These directory reads do not authorize lock-screen previews.
See [reply notification consent and captions](03-configuration.md#optional-reply-feed-for-a-separate-access-gateway).
Settings retain the existing controls; a missing capability stays hidden.

Optional avatars: current passport interfaces.telegram.bot_username → local
state/telegram-runtime/avatars/<normalized username>.jpg under IAPEER_ROOT.
Private file and directory, up to 256 KiB, refreshed by the producer within
24 hours. Web has no Telegram credentials or external image URLs. Initials are
the fallback.

### Protected detail requests

Read `GET /api/detail-mode` for the current revision. All three POSTs
require same-origin JSON (`Content-Type: application/json`, at most 1024
bytes), `X-Owner: 1` and that revision. A stale revision returns 409.
The paired browser sends `X-Session-Family` to Gate; for peer requests
Gate sets the upstream `X-Iapeer-Peer` after checking access. A trusted
direct client supplies the matching peer header itself.

- `/api/detail-mode`: `{enabled,revision}`. Changing mode rotates the revision.
- `/api/current-tool`: `{peer,revision}`. The client accepts a label only
  while the same summary row, tool, start and mode revision are current.
- `/api/tool-detail`: `{peer,turnId,detailId,revision}`. The browser also
  sends `X-Action-View: 1`; this is **not** a signature. Only the paired
  gateway can add the optional upstream proof described below.

Detailed requires explicit consent, affects all authorized sessions, and is
revoked by switching back to Standard. Tool bodies are not in the list, replay
or ordinary tool events. Existing owner-visible IAP messages are not tool
bodies. Disclosure is a separate no-store request bound to the current mode
revision and exact step. For supported native records the server verifies the
source event or a unique, anchored legacy sequence. Never match by timestamp
alone. Truncated bodies are marked. Recorded JavaScript is text, never evaluated.
A withheld input or output has an explicit reason; a private read also
withholds unlabelled output. This recognizer handles known envelope and
credential formats, not arbitrary encoding or unlabelled secrets.
Restricted internal records, missing or ambiguous sources and lookup limits are not a reason to
disclose another call. Discovery reads at most 1 MiB per header; native lookup
has a 160 MiB journal budget and a 2.4 s cooperative deadline. Use a paired
gateway with the correct HTML digest and explicit route support.

Codex Patch: enable Detailed before the edit, expand the work block and select
the change action. Only an exact FileChange commitment can disclose a diff; the file
itself is never read. The entire batch is checked before truncation.
Unbound entries retain names only. Applied requires completed FileChange;
failed and unknown rows show attempted changes, not a claim about disk
state. A script can fail before producing any FileChange. Shell writes,
JavaScript source and command output are not evidence of an applied patch.

### Optional owner action details

Default: off. The rules above still apply to ordinary requests. A paired
owner-only gateway can separately enable signed action disclosure. Configure
`IAPEER_OWNER_ACTION_KEY_FILE` with an absolute canonical path to a private
single-link regular file (0600, owner-only parent 0700, same UID). Provision
32 random bytes as 64 lowercase hex characters without LF; never put the
key in arguments, environment, logs or browser storage. This feature assumes
a trusted host and gateway, not protection from processes running as that UID.
Never enable on a shared or multi-user surface.

Only POST /api/tool-detail with Detailed enabled and the current revision
accepts an X-Owner-Action v1 proof. The gateway must enforce current session,
peer allowlist, same origin and X-Action-View: 1 before signing, verify the
response and recheck access before delivery. Request proof is dot-separated
v1, Unix seconds, random 16-byte hex nonce and HMAC-SHA256 hex over those first
three components and SHA256 hex of the exact body, joined with LF. Window ±15 s,
one use per process. Response proof is v1, nonce and HMAC over response-v1,
nonce, X-Owner-Recipient (the other party for IAP, otherwise empty), and body hash,
joined with LF. Require both parties to be allowed for IAP. Never forward internal
proof headers. An invalid proof is not downgraded to unsigned access.

This route returns recorded tool arguments and results **including sensitive
values**. It selects action fields, never surrounding prompts, reasoning,
compaction summaries or files named by a tool. Arbitrary text already printed
by a tool can itself contain private information; there is no semantic scrubber.
Provider truncation cannot be undone. No match, ambiguous evidence, incomplete
journals or resource limits are explicit. Limits include 16 MiB per journal
line or response, two concurrent lookups and the journal budget above.
New Detailed recordings commit separate result rows too. Earlier outbound
receipts without a commitment require the preceding commitment and a matching
receipt; unbound requests are unavailable. Script and native actions are
distinct records, not an inferred call tree. Expanded cards expire individually
after 30 minutes idle; mode loss, suspension, leaving the chat or losing access
clears the transient bodies earlier. Disable Detailed and the gateway option
before removing the key or rolling back the paired client.

### Peer-to-peer IAP cards

A confirmed input (including a cause) and a native outbound IAP action
each occupy their own row at their event time. The transport label describes
the channel, not the human identity of the sender. Other owner channels
appear on the right. Web's own outgoing bubble remains the only copy of
the corresponding Web input. Short public previews need no request. Long
or protected messages have individual disclosures; opening a work block
does not fetch private peer bodies.

For managed Codex, Web checks the input and typed user item in the same
supervised interval against the exact delivered host receipt without a
manual resolution, including the original submission and native position. A queued
receipt with no position also requires an unambiguous complete root scan.
On resume, every byte back to zero must be covered by contiguous closed
intervals of the same supervisor-bound root. Previous intervals can only
veto a duplicate: the turn, both carriers and the receipt still have to
belong to the receiving interval. Batch order does not identify deliveries.
Web retains a private binding in dialog.sqlite (delivery, native identities,
content commitment and ordered attachment references). Older activity
without native input IDs also needs independent evidence from that turn:
a committed action, the complete action sequence including an accepted
send, or unambiguous projected speech. Recovery reads only pinned intervals
for retained activity, newest first, up to 192 MiB per peer. Expired evidence,
unbound runtimes and ambiguous matches cannot grant access. Existing legacy
previews are marked unverified. Recovery never inserts chat messages,
moves a read cursor, sends anything or triggers notifications.

A verified incoming row can carry `files` and a negative `fileRef`. The
owner-file route uses `iN` for reference `-N`, disjoint from positive Web
message IDs. It validates the selected recipient, slot and opaque grant;
only the recorded recipient spool entry with matching bytes may be served.
Neither outgoing tool arguments nor an envelope quoted in text can grant
a file. Displaying a party grants no rights to open or control its chat.

On a direct console connection no signed IAP body is requested. A failed
read through a paired gateway cannot displace an available public preview.

In Detailed mode the paired gateway may pass a separate opaque
`messageId` on the incoming cause, later incoming messages and outgoing
IAP receipts. These handles are not authorization. The client uses them as
`detailId` on the same signed endpoint, with access checked for the selected
peer and the signed party checked against the typed message. For incoming messages X-Owner-Recipient identifies the other party
(the sender). The response contains only the parsed message in `input`, no
envelope, attachment paths, other arguments or receipt. A complete retained
ledger body is authoritative even on older turns. A discarded or truncated
outbound body requires a committed receipt; otherwise the response explains
unavailability. Previews remain filtered. The client prioritizes the
clicked message and visible slots, with at most two concurrent message
and caption reads combined. Closing a card or its block cancels its
requests and discards private text and receipt details. A late response
cannot repopulate a closed or replaced card. Lease loss clears all private
bodies. Returning to an open chat requires fresh authorized reads.

### Live runtime limits

`/api/runtime-limits` reports observations, not launch configuration,
provider queries or proof of a billing account. The `codex` and `claude`
arrays contain `{minutes,remaining,resetAt}`: 300 or 10080 minutes,
percent left and reset time in epoch seconds. The optional `models` map
uses runtime IDs as keys, e.g.
`{"codex":{"model":"gpt-6.3-astra","effort":"ultra","contextUsed":42180,"contextWindow":258400}}`.
Model and effort are independently optional. Model IDs must match
`[A-Za-z0-9][A-Za-z0-9._-]{0,63}` and pass additional checks for paths,
identifiers and credentials. Effort is one of `none`, `minimal`, `low`,
`medium`, `high`, `xhigh`, `ultra`, `max`.
Only a confirmed Codex or Claude model may carry the optional pair of
integer token counts `0 < contextUsed <= contextWindow <= 1000000000`.
An incomplete or invalid sample omits both numbers without affecting
the remaining fields. Capacity never comes from a model lookup table.

Web checks the peer profile, working directory and Fleet live status.
Codex and Claude also require a supervisor PID and start token, a unique
child and evidence from this launch. Configure non-default roots in the
Web service environment.

- **Codex:** macOS `lsof` must identify one open root rollout under
  `CODEX_HOME/sessions` (default `~/.codex/sessions`). The latest Codex
  token-count sample in the last 512 KiB supplies quota. Model and
  effort come from the root `turn_context`, not child activity. The first
  read scans up to 32 MiB of complete records (2 MiB per line); subsequent
  reads reuse a checked cursor and parse appends. A new task clears the
  previous context until another is observed. The latest root
  `token_count` supplies `info.last_token_usage.input_tokens` (already
  includes cached input) and `info.model_context_window` together.
  Session totals and output do not count. A new turn context, compaction,
  rollback or abort invalidates the pair. A normal completion retains
  the last measurement, not late samples for the sealed turn.
- **Claude:** `CLAUDE_CONFIG_DIR/sessions/<pid>.json` (default root
  `~/.claude`) selects the matching statusline-injector
  `state-<session_id>.json` under `STATUSLINE_STATE_DIR` (default
  `~/.claude/statusline-injector`). Read `rate_limits`, `model.id` and
  `effort.level` independently. In `context_window`, use
  `context_window_size` and the sum of `current_usage.input_tokens`,
  `cache_read_input_tokens` and `cache_creation_input_tokens` from that
  same request. All three inputs are required. No session total or
  global state file is used.
- **OpenCode:** Fleet's `provider/model` must agree with the plugin's
  `private_dir/state.json`, including peer identity, cwd, a session and
  launch ID and a running or idle state. Only the model part of the last
  assistant observation in that session is returned. No effort, context
  size or quota is inferred.

The chat header shows one live agent at a time. The executing runtime
takes precedence over recent activity and the default. Press the model
or its windows to inspect the selected peer's configured agents. This is
a read-only projection of the same response and Fleet snapshot: no
switch, wake, new request, focus transfer from the draft or history entry.
If none are live, only a neutral disclosure remains. Missing observations
are explicit, never inferred from a different peer, launch or provider.
The list and header discard expired windows even without another response.

Command and working indicators use the runtime of the activity summary
in the directory and of the individual turn in the transcript and chat
header, not the current default. Text remains visible in both themes;
old actions retain their own colors and unknown sources stay neutral.

A model
such as **GPT-6.3 Astra · Ultra** appears above the windows. When both
counts are known, a clockwise ring replaces the runtime dot and shows
the unrounded fraction. The adjacent figures use whole units below 1000
and rounded thousands otherwise (132908 / 258400 → **133k/258k**).
Hover and the accessible name give the exact counts. A missing
model does not hide valid windows, or vice versa. Reset times use Moscow
time. The visible selected chat refreshes every minute and after closing
a live Codex or Claude turn in its activity stream (coalesced over 300 ms).
No extra reads on tokens, steps, renders, sealed-turn replays or Fleet
notifications for other peers. A peer or live runtime change invalidates
earlier requests.

### MCP card headings

Turn steps and live tool events may independently include `mcpServer` and
`mcpTool` (filtered ASCII identifiers, 1–256 characters). They describe a
native MCP completion, an explicit MCP namespace or an unambiguous qualified
name. They do not change the detail request identity, add a call, or include
arguments, results or the private source commitment. IAP uses its own cards.
Older turns can recover names from a bounded, page-wide local replay matching
exact commitments. Missing sources, limits and unsupported names fall back to
the available fields; no name is inferred from a script, timestamp or output.
No browser detail request is needed to render headings.

### External actions and private titles

The Web and Action cards are projections, not raw provider events.
Codex uses response calls and completed items from the matching thread and
turn. An Extension, ImageView, typed operation or an execution envelope with
action fields can stand on its own. A completion paired by ID with a request
does not imply another call. User and agent messages, reasoning, protocol,
assessment, compaction and subagent lifecycle records are not new operations.
Claude uses tool-use blocks and matching result blocks. OpenCode uses tool
parts and operation-shaped parts with a call ID and state, not session errors,
permissions or compaction. No action is inferred from script text or output.
To check for unclassified Codex items run
`bun scripts/check-actions.ts /path/to/rollout-*.jsonl` in the source tree.
Only counters are printed. An unclassified or unreadable record fails the check.

Public fields are optional filtered identifiers (actionName, appName), fixed
actionKinds from parsed command/change types, and webAction from the native
action (search, openPage, findInPage, other). Only the opt-in gateway may
forward webTitleId. This separate handle uses the signed detail POST and
returns only the compact query/hostname/pattern or explicit Computer Use title
as input. Web captions use at most three lines. Exact URLs and full search
text remain in the expanded action. The client loads titles only for
expanded work blocks and groups in Detailed mode, clears them like IAP
bodies, and never treats them as HTML or links. Full action fields still
require a separate disclosure. Unknown fields outside the recognized action
schema are not automatically exposed. Arbitrary newly invented protocols
cannot be classified on type strings alone.

Legacy enrichment is read-only and bounded. The old tool commitments from
one native scope must match ledger steps in order. The browser receives no
locator. No reconstruction across missing anchors, unverifiable sources,
absent ledger turns, or mismatched scopes. The stored ledger is not rewritten.

### Paired tab continuity

The client advertises `window.gateContinuitySupported`. Only a gateway
which continues to check the active session in the background may opt in
with `window.gateContinuity === true`. Without both sides, hiding a tab
continues to suspend private views. The flag is a lifecycle agreement, not
authorization. It does not grant access or extend an idle deadline.

In the verified session an ordinary visibility change keeps the same four
open streams (with a peer selected), draft, reading position, disclosure
state and normal checks. Private DOM content can remain present in a hidden
tab, including while switching applications or minimizing a standalone app.
The microphone is stopped and no additional browser storage is used.
Return rechecks the detail lease and individual deadlines, not
a fresh 30-minute grace period. The gateway must not renew a session based
on background traffic. On lock, real freeze, pagehide, or an overdue access
check it must suspend the surface and verify access before recovery.
Operating systems may delay or suspend background work; no delivery while
the process is frozen and no preservation of in-memory drafts on discard
are promised.

### Summary heartbeat and history recovery (0.22.56)

On the existing activity summary stream, the initial mode and changes also
carry a detail-pulse event; this event replaces the 25-second hb there.
Its JSON contains only enabled, revision and at (server Unix milliseconds).
The gateway validates the session on delivery, binds the frame to its
family and checks its age against an authenticated time sample. Only a
positive gatePulse decision on the current stream may replace the legacy
15-second detail lease and its HTTP refresh with a 600-second maximum,
minus frame age. It cannot extend idle, absolute or card expiry. A summary
error signals gatePulseLost for immediate verification. Revocation,
offline, logout and real suspension remain independent of the heartbeat.
With no supporting overlay the original short lease still applies.

Background safety polls: fleet snapshot every minute, limits, approvals
and notices every two minutes, subject to browser scheduling. Event-driven
updates continue. Reopening the selected activity stream reconciles missed
completed turns using the existing session page then older pages up to the
known boundary (limited to retained history). The message stream has a
separate cursor. Neither reconciliation runs on an ordinary tab switch.

### Quoted replies and unread navigation (0.22.78)

Select text in one reply or public turn comment and choose **Ответить**.
The excerpt belongs to this peer's in-memory draft. Removing it leaves the
typed answer intact. Sending submits one ordinary message, with a labeled
quote (each line prefixed by `> `) and a separate answer. Neither part
is a slash command. The combined text is subject to the normal length and
delivery checks. No new write endpoint or automatic retry is involved.

The numbered arrow points to the first missed reply in transcript order.
The separate down arrow goes to the tail. Counts track unique incoming
message IDs, not work steps, receipts or the owner's messages. A push
can land after a missed reply: only rows whose start is visible in the
active chat are cleared. These are local UI hints, not read receipts.
Installed paired apps retain numeric replay coordinates for the current
login only (stream head and up to 500 missed IDs, no text or peer names).
Recovery after discard depends on available storage and retained replay.

On an installed app, a confirmed browser subscription without a matching
server registration offers a shortcut to notification settings. Reconnecting
requires an explicit action. Preview permission is separate. Network errors
and missing browser subscriptions are not evidence of a lost registration.

### Prepared first screens (0.22.57)

Only a visible, online paired client with a verified session, the 40/12
page contract and no data-saver request speculates. It reads the existing
scoped turns then messages, one low-priority request at a time, for up to
four other agents. Hover, unread state and activity during the last hour
determine priority. Selection cancels unrelated background work. No per-agent push
subscriptions, detail requests, attachment fetches or acknowledgements are
made by the queue. A prepared page has a five-minute reuse window and a
750,000 UTF-16 unit JSON admission limit per response. Speculation does not
populate offline scopes, unread counts or replay cursors.

Since 0.22.66, selecting the same peer can take over an unfinished
first screen within the same admission and freshness window. An already
requested page is not fetched again. If only turns have started, messages
start immediately. Temporary read failures back off independently, starting
at 1.5 seconds and capped at 15 seconds. Text need not wait for the turn
page. Switching away or suspending access cancels unfinished reads and
timers. A transferred page keeps its original stream epoch; subscription
head comparison still repairs gaps and invalidates an outstanding old
session boundary. See `tests/slow-history.mjs` (WebKit and Chrome).

After a real selection, normal history and offline rules apply. A separate
pool retains ordinary detached nodes for up to three visited screens,
favoring frequent visits (60 nodes per screen; one million markup units
per screen for both pools). Media, pending rows and private disclosures
are not parked. The ledger of already visited chats is separate. The
pools are tab-only and cleared on access suspension, offline and pagehide.

The initial scoped turns page with limit 12 and the subscribed activity
stream (event turn-head) may carry the same 32 lowercase hex head. Two
opaque, process-local equality hints cover the session boundaries and the
peer's turn revision including out-of-order completions. They authorize
nothing. Compare only on the current subscription. A mismatch or absent
event uses normal turn recovery; a changed boundary also reconciles the
scoped messages. Unchanged projections need no new turns request.
