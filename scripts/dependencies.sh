#!/bin/sh
# Fetches the Blood packages of package.lock, unless they are here. --frozen only verifies them, so
# a new checkout needs the ordinary fetch first. Never build with a rewritten lockfile.
set -eu
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)
if "$blood" pkg fetch --frozen > /dev/null 2>&1; then exit; fi
saved=$(mktemp "${TMPDIR:-/tmp}/regent-lock.XXXXXX")
trap 'rm -f "$saved"' EXIT
cp package.lock "$saved"
"$blood" pkg fetch
cmp "$saved" package.lock || { echo "blood pkg fetch changed package.lock" >&2; exit 1; }
"$blood" pkg fetch --frozen
