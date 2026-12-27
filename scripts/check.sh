#!/bin/sh
# What CI runs on Regent itself. ci.yml also builds the docs site and tests the Claude Code plugin.
# The parts that do not depend on each other run side by side.
#   scripts/check.sh              all of it
#   scripts/check.sh code         types, lint, unit tests and the crash test
#   scripts/check.sh e2e          an optimized build and the end-to-end tests
#   SEEDS=3000 scripts/check.sh   for a longer crash test
set -eu
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)

code() {
  "$blood" check && "$blood" lint && "$blood" test && "$blood" test --seeds "${SEEDS:-400}" -k "after a crash"
}
e2e() { scripts/build.sh && tests/e2e.sh build/regent; }

scripts/dependencies.sh
case ${1:-all} in
  code) code ;;
  e2e) e2e ;;
  all)
    code & code=$!
    status=0
    e2e || status=1
    wait $code || status=1
    exit $status ;;
  *) echo "usage: scripts/check.sh [code | e2e]" >&2; exit 2 ;;
esac
