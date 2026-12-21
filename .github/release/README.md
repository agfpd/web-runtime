# Web release operator procedure

Trust boundary: reviewed main, reviewed release tag, dedicated operator account on
the Mac mini. No GitHub job, listener, webhook or self-hosted runner on that Mac.
The Mac does **not** poll GitHub for work. Never run this procedure on a PR or
unreviewed tag: it executes the candidate's actual native proof on the Mac.
Do not use the legacy version-bumping shortcut for an accepted candidate.

1. Prepare one reviewed, clean local semver commit on main. Never move a tag.
   **Before PM / Gate review and before push**, on the trusted Mac with
   Bun 1.3.13, from the trusted root (no tag needed yet):
   `sh .github/release/candidate.sh FULL_COMMIT vX.Y.Z /absolute/new-directory`.
   Save the output: the producer extracts the exact tgz and runs the full
   native proof before writing either file. Failure blocks handoff and push.
   This preflight is unsigned and never replaces the final Mac receipt.
   Only after acceptance and explicit release GO create the matching
   annotated tag and push the accepted commit and tag.
   Only transfer the archive alongside candidate.json; require the manifest
   commit, tag and SHA-256 to match the accepted pair. Never take a loose
   npm pack output. The producer shared with the release gate checks both
   Node and its zlib build and refuses to overwrite a candidate. Inspect package
   contents. Preserve the accepted tarball and previous registry tarball,
   integrity and rollback proof separately. A version bump changes the bytes.
2. On the Mac mini in the trusted repo root with Bun 1.3.13, from main
   containing the tag, set TAG and SHA to the accepted values. Use a fresh
   receipt path, never overwrite a previous success:
   ```sh
   set -eu
   receipt="$(mktemp -d)/mac.json"
   npx -y -p node@26.4.0 node .github/release/gate.mjs mac "$TAG" "$SHA" "$receipt"
   gh workflow run publish.yml --ref main --json < "$receipt"
   ```
   This is a **rehearsal**, including both hosted checks. For an authorized
   real release only, repeat with a new receipt and append `--publish` to
   the **mac** command. The mode is signed, not a checkbox override.
   Push main and the tag before dispatch. The Mac re-packs, checks SHA-256,
   extracts into a fresh directory, runs the actual signature/install,
   HTTP, rejection and recovery proof, checks SHA-256 again and signs.
   Failure produces no new receipt.
3. Guard verifies the main-pinned Ed25519 key, repo, tag, resolved commit,
   SHA-256 and purpose. Ubuntu quality requires identical bytes, exact core
   pin, frozen install, vendor check, tests and typecheck. Only publish has
   OIDC write; it independently verifies and packs again, does not execute
   tag scripts, publishes only those bytes and compares npm SHA-512.
   Keep the npm trusted publisher bound to this repo and publish.yml.
4. Follow individual jobs via `gh run view RUN_ID --json jobs`. A successful
   **publish** job plus independent registry latest/integrity confirmation
   permits the normal rollout; do not wait for overall workflow completion.
   A skipped publish is **not** publication. The hosted macOS **native** job
   runs in parallel to quality with no OIDC and is not a publish dependency.
   Generic push/PR CI remains separate. Never re-run publish just because
   the workflow is red: check npm first.
5. The independent job failing, timing out or being skipped after a good
   guard triggers an Ubuntu alert job, error annotation and private issue
   assigned to the triggering operator. Watch the run as well: manual workflow
   cancellation, GitHub outages or missing issue permissions may prevent
   notification. Inspect runner acquisition vs actual proof failure. Retry
   only native for capacity errors; for a genuine regression suspend rollout,
   notify the PM, verify the installed binary and restore the compatible
   accepted backup if necessary. No automatic rollback or npm unpublish.
   A corrective release requires a fresh version and receipt.

## Signing key

Only the public key belongs in git. The separate binary PKCS#8 Ed25519 key
is local to the Mac operator (`~/.local/share/web-runtime-release/mac.der`,
directory 0700, file 0600), not an npm or GitHub credential. Do not copy it
to CI, the repo, evidence archives or another machine. Replace a missing or
compromised key with a new local Ed25519 pair and explicitly review the
public key replacement on main before use. Protect main, release tags and
workflow edits; the signature attests the operator, not hardware integrity.
A compromised local account or a workflow administrator is outside this
gate's protection. A receipt can only be reused for identical inputs.
