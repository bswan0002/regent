#!/bin/sh
# Pictures of real screens with made-up data, to look at a change to what the TUI draws.
#   scripts/shots.sh                          every scene of tests/shots.py, at a wide, a usual and a narrow size
#   scripts/shots.sh inbox palette 100x30     these scenes, at this size
#   scripts/shots.sh --against COMMIT [...]   only the frames in which the character or the style of a cell is not
#                                             as in COMMIT. The build of each plays the scenes of this checkout
# Replaces build/shots with a PNG and a text file for each, a report.txt, and an index.html that holds the pictures.
# --against keeps the build of the last COMMIT in build/base. Give a hash: another worktree can move origin/main.
set -eu
cd "$(dirname "$0")/.."
against=
if [ "${1:-}" = --against ]; then
  against=$(git rev-parse --verify --quiet "${2:-}^{commit}") ||
    { echo "usage: scripts/shots.sh [--against COMMIT] [SCENE...] [COLSxROWS...], and '${2:-}' is no commit" >&2; exit 2; }
  shift 2
fi
scenes=$*
# The library is compiled for one version of Python, and the latest one leaves out the Python of macOS.
pillow=$(python3 -c 'import sys; print("13.0.0" if sys.version_info >= (3, 11) else "11.3.0")')
lib=$(scripts/cache.sh)/pillow-$pillow-$(python3 -c 'import sys; print(sys.implementation.cache_tag)')
if [ ! -d "$lib" ]; then
  python3 -m pip install -q --disable-pip-version-check --only-binary :all: --target "$lib.$$" "pillow==$pillow"
  # Another checkout may have been first.
  mv -n "$lib.$$" "$lib"
  rm -rf "$lib.$$" "$lib/$(basename "$lib").$$"
fi
base=$PWD/build/base/$against
build_base() {
  # A build writes its version last.
  [ ! -x "$base/build/regent" ] || [ ! -f "$base/build/regent.version" ] || return 0
  rm -rf build/base
  mkdir -p "$base"
  git archive "$against" | tar -x -C "$base"
  # A store follows one source at a time. Without BLOOD_DB, Blood has one for each checkout.
  [ -z "${BLOOD_DB:-}" ] || export BLOOD_DB="$BLOOD_DB-base"
  "$base/scripts/build.sh" --dev
}
status=0
if [ -n "$against" ]; then build_base & other=$!; fi
scripts/build.sh --dev || status=1
[ -z "$against" ] || wait "$other" || { echo "$against does not build" >&2; status=1; }
[ $status = 0 ] || exit 1

out=$PWD/build/shots
rm -rf "$out"
frames=$(mktemp -d "${TMPDIR:-/tmp}/regent-shots.XXXXXX")
trap 'rm -rf "$frames"' EXIT
mkdir -p "$out" "$frames/before" "$frames/after"
shoot() { SHOTS_OUT=$frames/$1 SHOTS=$scenes tests/e2e.sh "$2" shots; }
if [ -n "$against" ]; then shoot before "$base/build/regent" > "$frames/log" 2>&1 & other=$!; fi
shoot after build/regent || status=1
set -- "$frames/after"
if [ -n "$against" ]; then
  # It may lack a command that a scene needs, which is no fault of this change. The report says so.
  wait "$other" || { cat "$frames/log"; touch "$frames/before/failed"; }
  echo "against $against:"
  set -- "$frames/before" "$@"
fi
PYTHONPATH=$lib python3 tests/frames.py "$out" "$@" || status=1
echo "$out/index.html"
exit $status
