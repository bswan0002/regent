#!/usr/bin/env bash
# Runs the live suite against an installed tarball rather than this checkout (#398): installs it
# into a scratch npm prefix and points the tests' CLI at it (`REGENT_TEST_BIN`, test/cliProcess.ts),
# so each Daemon, Driver, and Adapter runs from the install. Live tests use the user's real Harnesses,
# Rex, and Claude plugin, as `vp run test:live` does.
# Usage: scripts/live-package.sh [tarball] [vitest arguments...]
#   (default tarball: the one `vp run build:package` left in dist/; default tests: every *.live.test)
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
if [[ ${1:-} == *.tgz ]]; then
  tarball=$1
  shift
else
  tarball=$(ls "$repo"/dist/regent-*.tgz 2>/dev/null | head -n 1)
fi
[ -f "$tarball" ] || { echo "live-package: no tarball; run \`vp run build:package\` first" >&2; exit 1; }

prefix=$(mktemp -d)
trap 'rm -rf "$prefix"' EXIT
npm install --global --prefix "$prefix" --no-audit --no-fund "$tarball"
package=$(cd "$prefix/lib/node_modules/regent" && pwd -P)

cd "$repo"
REGENT_LIVE=1 REGENT_TEST_BIN="$package/bin/regent.js" vp test run "${@:-.live.test}"
