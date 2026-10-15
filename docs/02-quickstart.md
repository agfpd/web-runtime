# 02 — Quickstart

Requirements: an iapeer host (daemon ≥ a version with the `web` launch adapter),
[bun](https://bun.sh) on PATH.

```bash
# 1. Install the package — bin on PATH + runtime manifest
npx @agfpd/web-runtime

# 2. Give the owner the web face (operator-add, like telegram/voicetalk)
iapeer create <owner> --runtime web
#    optional: WEB_RUNTIME_PORT=9000 iapeer create <owner> --runtime web

# 3. The foundation hosts the console as the always-on session web-<owner>.
#    Check it:
web-runtime doctor --json      # run inside the owner's peer folder
curl -s http://127.0.0.1:8787/api/meta
```

Open `http://127.0.0.1:8787/` locally, or put your tunnel + auth gate in front of the
port for external access.

## Executable signature at install/update

On macOS, both source compilation and copy-self installation verify the staged
executable with `/usr/bin/codesign --verify --deep --strict` before replacing the
installed binary or writing the manifest. A valid signature is kept unchanged.
An invalid/absent signature is repaired with `--force --sign -`, then strictly
verified again. Verification/repair failure aborts the install, removes the stage,
and leaves the previous binary and manifest untouched. No keychain identity is
created, and no signing step runs on other platforms.

This is the runtime-package pre-activation signature check, not notarization or
an external Gatekeeper approval. See Apple's [Code Signing Tasks](https://developer.apple.com/library/archive/documentation/Security/Conceptual/CodeSigningGuide/Procedures/Procedures.html)
for the strict verification flags.

## Chatting

- Pick a peer in the sidebar, type, Enter. The message is delivered from the owner's
  web identity (`from-runtime=web`).
- A peer's reply addressed with `send_to_peer(<owner>, runtime="web")` appears in the
  open page live. Replies without `runtime="web"` go to the owner's default runtime
  (usually telegram) — the appended modality frame tells peers how to reach the
  console.

## Dev loop (from a source tree)

```bash
bun install
bun test && bun run typecheck
# sandbox run (any folder with a .iapeer/peer-profile.json of a natural peer):
bun src/cli.ts run --port 8787
```

## Verify an exact release candidate (macOS)

The npm archive contains its own standalone acceptance proof. It needs macOS and
Bun, but no repository checkout, npm install, daemon, keychain identity or host
configuration. Unpack the candidate into a fresh directory, then run:

```bash
tar -xzf /absolute/path/to/agfpd-web-runtime-0.21.1.tgz -C /fresh/directory
bun /fresh/directory/package/scripts/verify-install.ts
```

The proof drives the package's real CLI install path: fresh compilation,
strict signature verification, actual console startup and HTTP page/meta/health,
byte-preserving compiled copy-self, unsigned native repair, and rejection of a
truncated Mach-O. After rejection, the previous binary/manifest SHA-256 hashes
must remain exact and the previous console must still start. A minimal fresh
Bun compilation is additionally accepted only if strictly valid and executable,
or rejected without publishing either surface. No signing commands are mocked.

All writable paths (HOME, temporary files, bin, root, profile, keys and history)
are isolated under a temporary directory; it is removed on exit. The console
uses an ephemeral loopback port, an empty daemon registry and a disabled IAP
sender. Only its own child process is stopped. No host service is activated.

Candidate preparation does not publish or activate the package. Record the
source commit and archive SHA-256 separately; re-run this proof for any changed
archive. The cloud `release` command bumps the version again and is not a way to
publish an already accepted exact candidate unchanged.
