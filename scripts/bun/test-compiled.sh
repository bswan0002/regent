#!/usr/bin/env bash
# Runs the tests that drive a real CLI and Daemon against an installed compiled package: only these
# files run the executable itself. The rest of the suite runs regent in the test's own process.
# Usage: scripts/bun/test-compiled.sh [tarball] [vitest arguments...]
#   (default tarball: the one `vp run build:bun` left in dist/bun/aot)
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
if [[ ${1:-} == *.tgz ]]; then
  tarball=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
  shift
else
  tarball=$(ls "$repo"/dist/bun/aot/regent-*.tgz | head -n 1)
fi

prefix=$(mktemp -d)
trap 'rm -rf "$prefix"' EXIT
npm install --global --prefix "$prefix" --no-audit --no-fund "$tarball"
bin=$(cd "$prefix/lib/node_modules/regent/bin" && pwd -P)

cd "$repo"
REGENT_TEST_BIN="$bin/regent.js" REGENT_TEST_RUNTIME="$bin/regent" vp test run \
  test/cliBin.test.ts test/cliDaemon.test.ts test/customSubcommands.test.ts \
  test/daemonLifetime.process.test.ts test/daemonStop.test.ts test/hooks.process.test.ts \
  test/restart.process.test.ts test/attachWrapper.test.ts "$@"
