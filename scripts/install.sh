#!/bin/sh
# Builds regent and installs it as DIR/regent.   scripts/install.sh DIR
# It refuses to replace a `regent` it did not build, such as the Node one.
set -eu
dir=${1:?usage: scripts/install.sh DIR}
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)
mkdir -p build "$dir"
"$blood" build -o build/regent
if [ -e "$dir/regent" ] && ! "$dir/regent" help 2> /dev/null | grep -q '^regent: named agents that message each other'; then
  echo "$dir/regent is another program: choose another directory, or remove it first" >&2
  exit 1
fi
# Renamed into place: a running regent keeps the file it started from.
cp build/regent "$dir/.regent.new"
mv -f "$dir/.regent.new" "$dir/regent"
echo "installed $("$dir/regent" --version) in $dir"
