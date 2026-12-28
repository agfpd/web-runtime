# Browser client source

Edit here, **not** in `src/client.html`. Run `node client/build.mjs` (or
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
| history | history/pages, append, events → order → projection | loaded journal and live turn stream merge here; receipts are a separate suffix |
| updating visible rows | history/reconcile, warm, position | keyed DOM, parked views and scroll anchors; not a virtual list with fixed row heights |
| dialog | dialog/messages, markdown, clipboard | markup, literal owner text vs rendered responses; no delivery decisions |
| turn | turns/stream → replay → patch, actions, replies, work-blocks, rows | step labels, disclosure and grouping must preserve history order |
| file | attachments/picker → staging → chips; download, incoming, reader | local draft, verified grants, visible media and disposable viewers; no implicit send |
| submit | composer/drafts, send → receipts/submit, probe, reconcile | no replay of an uncertain POST; vault is not the draft |
| navigation | navigation/screens, edge, select | history coordinates only; no peer or document in URLs |
| notifications | push/device, presence, route | authenticate and resolve before entering navigation |
| connection | app/bootstrap, connection/profile, streams, suspend, gate | session family, lifecycle and cancellation |
| fleet | fleet/snapshot, directory, runtime, limits | independent of transcript rendering |

Pure `.mjs` units are real modules imported by tests. Use one-line named
imports from earlier units and a named export list at the top. Only these
lines are omitted from the classic script. No alias, default, re-export or
package resolution. Keep globals out of pure modules. Existing stateful
`.js` units share the classic scope and event order; these are **not**
isolated modules. Keep new state local and pass dependencies explicitly,
as they move out of this shared scope. Run browser scenarios against the
assembled page, not substitutes for it.
