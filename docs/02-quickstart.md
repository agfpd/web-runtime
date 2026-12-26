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

The binary and manifest are prepared before either is published. If a synchronous
manifest-publication error occurs after the binary rename, the installer restores
the previous binary inode/signature (including a legacy symlink), or removes the
binary of a failed first install. The old manifest is never overwritten on this
failure path. A blocked root such as `IAPEER_ROOT` pointing to an ordinary file
therefore cannot leave a new binary paired with an old manifest.

This is synchronous rollback, **not** a crash-atomic two-path transaction:
power loss, SIGKILL and concurrent installers are outside this guarantee. The
directories must support same-filesystem rename and hard links for regular-file
backups; inability to prepare a backup aborts before publication. A second I/O
failure that also prevents rollback is reported explicitly, with the retained old
binary backup path; recovery cannot be guaranteed on an unwritable/lost filesystem.
Best-effort cleanup may leave uniquely named temporary files if deletion is denied.
Documentation remains best-effort and outside the binary/manifest transaction.

This is the runtime-package pre-activation signature check, not notarization or
an external Gatekeeper approval. See Apple's [Code Signing Tasks](https://developer.apple.com/library/archive/documentation/Security/Conceptual/CodeSigningGuide/Procedures/Procedures.html)
for the strict verification flags.

## Chatting

- Pick a peer in the sidebar, type, Enter. The message is delivered from the owner's
  web identity (`from-runtime=web`).
- A peer's reply addressed with `send_to_peer(<owner>, runtime="web")` appears in the
  open page live. Replies without `runtime="web"` go to the owner's default runtime
  (usually telegram). The web origin is in the envelope, not appended to your text.
  Set `WEB_RUNTIME_FRAME=1` only to restore the legacy reply hint.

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
tar -xzf /absolute/path/to/agfpd-web-runtime-0.21.2.tgz -C /fresh/directory
bun /fresh/directory/package/scripts/verify-install.ts
```

The proof drives the package's real CLI install path: fresh compilation,
strict signature verification, actual console startup and HTTP page/meta/health,
byte-preserving compiled copy-self, unsigned native repair, and rejection of a
truncated Mach-O. After rejection, the previous binary/manifest SHA-256 hashes
must remain exact and the previous console must still start. A minimal fresh
Bun compilation is additionally accepted only if strictly valid and executable,
or rejected without publishing either surface. No signing commands are mocked.

It also runs real ENOTDIR and late EACCES publication failures against a distinct,
strict-valid previous native executable. The late failure changes only a sandbox
directory's permissions around the actual `renameSync`; the old binary's inode,
signature, bytes and mode must be restored and the old manifest unchanged. A
successful native upgrade and staged binary/manifest/docs recovery must both run
the console and answer HTTP. Run as an ordinary, non-root user (EACCES is real).

For a before/after comparison with an unpacked previous package and an optional
readonly accepted backup containing `baseline.json` and `backup/`, use:

```bash
bun /fresh/directory/package/scripts/verify-install.ts \
  /fresh/directory/package /unpacked/previous/package /absolute/accepted-backup
```

The previous package must exhibit the pre-fix ENOTDIR defect; the proof asserts
its binary replacement and unchanged manifest before repeating the same input
against the candidate. Without a backup argument, it creates its own distinct
valid ad-hoc native fixture. Without a previous-package argument, it checks only
the candidate. No host backup or network connection is required for the default
self-contained proof.

All writable paths (HOME, temporary files, bin, root, profile, keys and history)
are isolated under a temporary directory; it is removed on exit. The console
uses an ephemeral loopback port, an empty daemon registry and a disabled IAP
sender. Only its own child process is stopped. No host service is activated.

Candidate preparation does not publish or activate the package. Record the
source commit and archive SHA-256 separately; re-run this proof for any changed
archive. The cloud `release` command bumps the version again and is not a way to
publish an already accepted exact candidate unchanged.
