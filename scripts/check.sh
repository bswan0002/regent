#!/bin/sh
# Everything CI runs. The parts that do not depend on each other run side by side.
#   scripts/check.sh              all of it
#   scripts/check.sh code         types, lint, unit tests and the crash test
#   scripts/check.sh e2e [1/2]    an optimized build and the end-to-end tests, or one share of them
#   SEEDS=3000 scripts/check.sh   for a longer crash test
set -eu
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)

code() {
  "$blood" check && "$blood" lint && "$blood" test && "$blood" test --seeds "${SEEDS:-400}" -k "after a crash"
}
e2e() { scripts/build.sh && tests/e2e.sh build/regent "$@"; }

scripts/dependencies.sh
part=${1:-all}
[ $# -eq 0 ] || shift
case $part in
  code) code ;;
  e2e) e2e "$@" ;;
  all)
    code & code=$!
    status=0
    e2e || status=1
    wait $code || status=1
    exit $status ;;
  *) echo "usage: scripts/check.sh [code | e2e [SHARE/SHARES]]" >&2; exit 2 ;;
esac
