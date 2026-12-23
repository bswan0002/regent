#!/usr/bin/env bash
# Runs the vitest suite on Bun's JIT, not on the compiled executable (test-compiled.sh does that).
# Vitest's fork pool needs an IPC call Bun lacks, so the tests run in threads.
# Usage: scripts/bun/test.sh [vitest arguments...]
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
cd "$repo"
if [ "$(uname)" = Darwin ]; then
  export REGENT_SQLITE_LIB="${REGENT_SQLITE_LIB:-$repo/dist/libsqlite3.dylib}"
  [ -f "$REGENT_SQLITE_LIB" ] || scripts/bun/build-sqlite.sh "$REGENT_SQLITE_LIB"
fi
# test/cliText.test.ts pins its zone with process.env.TZ, which a thread cannot, on Node either.
export TZ=UTC
export BUN_OPTIONS="--preload=$repo/scripts/bun/sqlitePreload.ts"
vitest=$(node -p 'require("node:fs").globSync("node_modules/.pnpm/vitest@*/node_modules/vitest/vitest.mjs")[0]')
# Left out: the lint plugin's tests, whose RuleTester refuses to run on Bun, and those of V8's compile cache.
exec "${BUN:-bun}" --bun "$vitest" run --pool=threads \
  --exclude 'oxlint-plugin-regent/**' --exclude test/adapterCompileCache.test.ts "$@"
