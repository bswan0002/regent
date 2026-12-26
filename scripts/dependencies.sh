#!/bin/sh
# Blood 0.0.19's --frozen verifies cached provenance receipts. A clean runner
# needs the ordinary fetch first. Never build with a rewritten lockfile.
set -eu
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)
saved=$(mktemp "${TMPDIR:-/tmp}/regent-lock.XXXXXX")
trap 'rm -f "$saved"' EXIT
cp package.lock "$saved"
"$blood" pkg fetch
cmp "$saved" package.lock || { echo "blood pkg fetch changed package.lock" >&2; exit 1; }
"$blood" pkg fetch --frozen
