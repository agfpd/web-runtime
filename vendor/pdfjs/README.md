# PDF.js for the attachment reader

Three byte-for-byte copies from the npm package `pdfjs-dist@6.5.438`
(Mozilla Foundation, Apache-2.0). The SHA-512 below is the verified npm
`dist.integrity` of the **archive**, not the hash of an individual script.

| Archive member | Local file |
| --- | --- |
| `package/legacy/build/pdf.min.mjs` | `pdf-display.js` |
| `package/legacy/build/pdf.worker.min.mjs` | `pdf-worker.mjs` |
| `package/LICENSE` | `LICENSE` |

The compiled server embeds both scripts as text. On an explicit open,
the reader requests the original through its existing grant. It loads
`/pdf-display.js` as an ES module with subresource integrity and gives
`PDFWorker` an explicit module worker port for `/pdf-worker.mjs`. The
worker is pinned in the build, not by the display script's integrity tag.
Render page content only: no PDF actions, annotations, XFA, WASM or
external resources. Engines without module workers can fall back to
server-rendered page images under the same grant, not a CDN.

## Reproduce or update from the repository root

For an upgrade, review the new release and replace **both** the version
and the independently approved archive digest before running this block.
Never refresh the expected digest from the download being checked.

```sh
(
  set -eu
  spec=pdfjs-dist@6.5.438
  sri=sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==
  d=$(mktemp -d)
  trap 'rm -rf "$d"' EXIT
  tgz=$(cd "$d" && npm pack --silent --ignore-scripts "$spec")
  test "sha512-$(openssl dgst -sha512 -binary "$d/$tgz" | openssl base64 -A)" = "$sri"
  tar -xOf "$d/$tgz" package/legacy/build/pdf.min.mjs > "$d/pdf-display.js"
  tar -xOf "$d/$tgz" package/legacy/build/pdf.worker.min.mjs > "$d/pdf-worker.mjs"
  tar -xOf "$d/$tgz" package/LICENSE > "$d/LICENSE"
  for f in pdf-display.js pdf-worker.mjs LICENSE; do
    test -s "$d/$f"
    echo "$f sha256-$(openssl dgst -sha256 -binary "$d/$f" | openssl base64 -A)"
  done
  cp "$d/pdf-display.js" "$d/pdf-worker.mjs" "$d/LICENSE" vendor/pdfjs/
)
```

Review the license and asset changes together. Update this record,
the version and SHA-256 pins in `tests/pdf-vendor.test.ts`, and the
display module integrity in `client/attachments/pdf.js`. Run
`node client/build.mjs`, then `bun test tests/pdf-vendor.test.ts tests/server.test.ts`.
Verify a multi-page document through the paired gateway, including the
worker, blocked external loads, saving the original and returning to chat.
