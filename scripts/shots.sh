#!/bin/sh
# Pictures of real screens with made-up data, to look at a change to what the TUI draws.
#   scripts/shots.sh                          every scene of tests/shots.py, at 178x16 and at 80x24
#   scripts/shots.sh inbox palette 100x30     these scenes, at this size
#   REGENT_TEST_BINARY=PATH scripts/shots.sh  of another build, such as one from before the change
# Replaces build/shots with a PNG and a text file for each, and an index.html that shows them all.
set -eu
cd "$(dirname "$0")/.."
# The library is compiled for one version of Python, and the latest one leaves out the Python of macOS.
pillow=$(python3 -c 'import sys; print("13.0.0" if sys.version_info >= (3, 11) else "11.3.0")')
lib=$(scripts/cache.sh)/pillow-$pillow-$(python3 -c 'import sys; print(sys.implementation.cache_tag)')
if [ ! -d "$lib" ]; then
  python3 -m pip install -q --disable-pip-version-check --only-binary :all: --target "$lib.$$" "pillow==$pillow"
  # Another checkout may have been first.
  mv -n "$lib.$$" "$lib"
  rm -rf "$lib.$$" "$lib/$(basename "$lib").$$"
fi
binary=${REGENT_TEST_BINARY:-build/regent}
[ -n "${REGENT_TEST_BINARY:-}" ] || scripts/build.sh --dev
out=$PWD/build/shots
rm -rf "$out"
mkdir -p "$out"
SHOTS_OUT=$out SHOTS_LIB=$lib SHOTS="$*" tests/e2e.sh "$binary" shots
for f in "$out"/*.png; do n=$(basename "$f" .png); echo "<h3>$n</h3><img src=\"$n.png\">"; done > "$out/index.html"
printf '%s\n' "$out"/*.png "$out/index.html"
