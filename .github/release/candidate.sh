#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"
exec npx -y -p node@26.4.0 node .github/release/candidate.mjs "$@"
