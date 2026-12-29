# Browser client source

Edit here, **not** in `src/client.html`. After `bun install --frozen-lockfile`,
run `node client/build.mjs` (or
`--watch`) and commit the generated page too. `--check` and `bun test`
catch drift. A checkout, compiled CLI and Gate all use that same file;
no runtime bundler, additional entry point or client source tree in npm.
For a page change coordinate the new page hash with the access gateway.
Ordinary ripgrep searches and Git diffs skip duplicate generated content.
Inspect it explicitly with `rg PATTERN src/client.html`,
`git diff --text -- src/client.html` or `git show HEAD:src/client.html`.

`index.html` sets both cascade and initialization order. Each `@include`
uses one whole source, once. Keep feature styles, markup and listeners
together by directory, not necessarily adjacent in the page. Narrow/wide
overrides are deliberately last in their respective style groups.

| Change | Start here | Boundary |
|---|---|---|
| history | history/journal, pages, append, events → order → projection | loaded journal and live turn stream merge here; receipts are a separate suffix |
| updating visible rows | history/reconcile, warm, position | keyed DOM, parked views and scroll anchors; not a virtual list with fixed row heights |
| dialog | dialog/messages, markdown, clipboard | markup, literal owner text vs rendered responses; no delivery decisions |
| replies | composer/selection, quote, drafts | native selection, per-peer excerpt, one literal submission and receipt |
| unread | history/inbox, unread, position | distinguish delivery, replay and on-screen visibility; never acknowledge by opening a peer |
| turn | turns/stream → replay → patch, actions, replies, work-blocks, rows | step labels, disclosure and grouping must preserve history order |
| file | attachments/picker → photo-source, photo → staging → chips; download, incoming, reader | local draft, verified grants, visible media and disposable viewers; no implicit send |
| submit | composer/drafts, visit, commands, send → receipts/queue, submit, probe, reconcile | no replay of an uncertain POST; vault is not the draft |
| navigation | navigation/screens, edge, select | history coordinates only; no peer or document in URLs |
| notifications | push/device, presence, route, jump | authenticate and resolve before entering navigation |
| connection | app/bootstrap, connection/profile, streams, suspend, gate | session family, lifecycle and cancellation |
| fleet | fleet/snapshot, directory, runtime, limits | independent of transcript rendering |

## Boundaries

All JS units are ES modules. Import named bindings directly from their
owner; list exports at the top. Keep commands where they mutate data.
Do not publish registries, mutable collections or a second copy of a
neighbour's state. DOM nodes, the selected peer, access profile and
session scope are shared inputs, not a general application store.

* A duplicate received on a page can still acknowledge a send. The
  journal calls the supplied acknowledgement before deduplication. It
  has no transport, DOM or receipt dependency. See `client-journal.test.mjs`.
* A push resolves a locator and asks navigation to enter a peer. Only
  navigation replaces history entries. The history owner checks the
  scope of a missing reply; position owns both centering and bookmarks.
  A document does not own either the bookmark or the draft.
* To change photo sizing edit `attachments/photo.js`. It accepts one
  file and returns cleaned pixels, thumbnail and dimensions. It cannot
  initiate a request. Staging owns offsets, cancellation and retries;
  a commit is a separate, explicit action.

## Delivery

The build parses each module separately and validates lexical references,
named imports and writes **before** scope hoisting into the synchronous
classic script. The page has no loader, module URLs or runtime dependency
container. Top-level bindings must be unique after hoisting. Only callbacks
may depend on later units; keep side effects in their original event order.
Use local paths, no alias, default or re-export. The build rejects undeclared
names even inside callbacks. This is a source boundary, not a sandbox
against another script in the same page. The access overlay uses the narrow
`app/lifecycle.js` interface, not private stream handles.

Import standalone logic directly in tests. Exercise browser effects against
the assembled page, not a replacement implementation.
