#!/bin/sh
# Runs the tests of one change. scripts/check.sh runs them all.
#   scripts/test.sh                      the unit tests
#   scripts/test.sh NAME...              what each NAME stands for. End-to-end tests run on a --dev build
#   scripts/test.sh --repeat N NAME...   N copies of end-to-end tests side by side on one build, to find a race.
#                                        Says how many failed, and shows the log of the first
# A NAME is an end-to-end test, a file in tests/ for the tests that use it, tui:all for those that drive a
# screen, a source file for its unit tests, or part of a unit test's name.
set -eu
cd "$(dirname "$0")/.."
repeat=
if [ "${1:-}" = --repeat ]; then
  repeat=${2:-}
  case $repeat in "" | 0* | *[!0-9]*) repeat= ;; esac
  if [ -z "$repeat" ] || [ $# -lt 3 ]; then echo "usage: scripts/test.sh --repeat N NAME..." >&2; exit 2; fi
  shift 2
fi
blood=$(scripts/blood.sh)
scripts/dependencies.sh
if [ $# -eq 0 ]; then exec "$blood" test; fi
is_source() { case $1 in *.blood) [ -f "$1" ] ;; *) false ;; esac; }
# Look every name up before the first test or build, so that a wrong one costs nothing.
wrong=0 e2e=
for name; do
  shift
  if found=$(tests/e2e.sh --find "$name" 2>&1); then e2e="$e2e $found"
  elif [ -n "$repeat" ]; then echo "$found" >&2; wrong=1
  elif is_source "$name" || "$blood" test --list -k "$name" > /dev/null 2>&1; then set -- "$@" "$name"
  else printf '%s\n' "$found" "no unit test has it in its name either" >&2; wrong=1; fi
done
[ $wrong -eq 0 ] || exit 1
status=0
for name; do
  if is_source "$name"; then "$blood" test "$name" || status=1
  else "$blood" test -k "$name" || status=1; fi
done
if [ -n "$e2e" ]; then scripts/build.sh --dev && E2E_REPEAT=$repeat tests/e2e.sh build/regent $e2e || status=1; fi
exit $status
