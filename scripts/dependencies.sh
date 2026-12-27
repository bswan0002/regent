#!/bin/sh
# Fetches the Blood packages of package.lock, once for each lock. Blood 0.0.19's --frozen verifies
# cached provenance receipts, so a new checkout needs the ordinary fetch first. Never build with a
# rewritten lockfile.
set -eu
cd "$(dirname "$0")/.."
# Beside the packages, so that it goes when they do.
stamp=.blood/pkgs/.regent-lock
if cat .blood-version package.blood package.lock | cmp -s - "$stamp"; then exit; fi
blood=$(scripts/blood.sh)
saved=$(mktemp "${TMPDIR:-/tmp}/regent-lock.XXXXXX")
trap 'rm -f "$saved"' EXIT
cp package.lock "$saved"
"$blood" pkg fetch
cmp "$saved" package.lock || { echo "blood pkg fetch changed package.lock" >&2; exit 1; }
"$blood" pkg fetch --frozen
mkdir -p .blood/pkgs
cat .blood-version package.blood package.lock > "$stamp"
