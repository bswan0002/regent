#!/bin/sh
# Everything CI runs. The parts that do not depend on each other run side by side.
#   SEEDS=3000 scripts/check.sh   for a longer crash test
set -eu
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)
mkdir -p build
"$blood" pkg fetch --frozen
"$blood" check
"$blood" lint
scripts/build.sh
"$blood" test & unit=$!
tests/e2e.sh build/regent & e2e=$!
status=0
wait $unit || status=1
wait $e2e || status=1
"$blood" test --seeds "${SEEDS:-400}" -k "after a crash" || status=1
exit $status
