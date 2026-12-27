#!/bin/sh
# Runs the tests of one change. scripts/check.sh runs them all.
#   scripts/test.sh            the unit tests
#   scripts/test.sh NAME...    the end-to-end test NAME, on a --dev build, or the unit tests of the file
#                              NAME, or the ones with NAME in their name
set -eu
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)
scripts/dependencies.sh
if [ $# -eq 0 ]; then exec "$blood" test; fi
status=0
for name; do
  shift
  if printf '%s\n' "$name" | grep -qx '[a-z_]*' && grep -q "^test_$name()" tests/e2e.sh; then set -- "$@" "$name"
  elif [ -f "$name" ]; then "$blood" test "$name" || status=1
  else "$blood" test -k "$name" || status=1; fi
done
if [ $# -gt 0 ]; then scripts/build.sh --dev && tests/e2e.sh build/regent "$@" || status=1; fi
exit $status
