#!/bin/sh
# What CI runs on Regent itself. ci.yml also builds the docs site and tests the Claude Code plugin.
# The parts that do not depend on each other run side by side.
#   scripts/check.sh              all of it, one checkout at a time on a Mac
#   scripts/check.sh quick        what takes seconds: whitespace, types, lint, dead code, adapters, licenses
#   scripts/check.sh code         the same, the unit tests and the crash test
#   scripts/check.sh e2e          an optimized build and the end-to-end tests
#   SEEDS=3000 scripts/check.sh   for a longer crash test
set -eu
cd "$(dirname "$0")/.."
part=${1:-all}
case $part in all | quick | code | e2e) ;; *) echo "usage: scripts/check.sh [quick | code | e2e]" >&2; exit 2 ;; esac
# Two full checks at once make each other's end-to-end tests time out.
if [ "$part" = all ] && [ -z "${REGENT_CHECK_LOCKED:-}" ] && command -v lockf > /dev/null; then
  lock=$(scripts/cache.sh)/check.lock
  lockf -ks -t 0 "$lock" true || echo "waiting for the check of another checkout" >&2
  REGENT_CHECK_LOCKED=1 exec lockf -k "$lock" scripts/check.sh
fi

# Blood's advice, most of it on its own packages, fails nothing. Leave it to `blood lint`.
lint() {
  found=$("$blood" lint 2>&1) && return
  printf '%s\n' "$found" | grep -v ' advice lint\[' >&2
  return 1
}
# Blood also lists what its own packages do not use, and the helpers that only tests use.
dead() {
  found=$("$blood" lint --dead 2>&1) || :
  case $found in *"total: "*" dead ("*) ;; *) printf '%s\n' "$found" >&2; return 1 ;; esac
  found=$(printf '%s\n' "$found" | awk '/^only tests use it/ { exit } $2 ~ /^src\//')
  if [ -n "$found" ]; then printf 'nothing uses:\n%s\n' "$found" >&2; return 1; fi
}
quick() {
  # Blood has no formatter yet, so this is all that is checked of the layout.
  if git grep --untracked -nIE '[[:blank:]]+$' >&2; then echo "trailing whitespace" >&2; return 1; fi
  { node_modules/.bin/tsc -p . && node scripts/licenses.mjs; } & adapters=$!
  status=0
  if "$blood" check; then
    lint & lint=$!
    dead || status=1
    wait $lint || status=1
  else status=1; fi
  wait $adapters || status=1
  return $status
}
code() { quick && "$blood" test && "$blood" test --seeds "${SEEDS:-400}" -k "after a crash"; }
e2e() { scripts/build.sh && tests/e2e.sh build/regent; }

blood=$(scripts/blood.sh)
scripts/dependencies.sh
scripts/modules.sh --dev
if [ "$part" != all ]; then "$part"; exit; fi
code & code=$!
status=0
e2e || status=1
wait $code || status=1
exit $status
