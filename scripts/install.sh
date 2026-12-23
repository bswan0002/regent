#!/bin/sh
# Builds regent and installs it as DIR/regent.   scripts/install.sh DIR
# It refuses to replace anything but an earlier build of this one.
set -eu
dir=${1:?usage: scripts/install.sh DIR}
mkdir -p "$dir"
dir=$(cd "$dir" && pwd)
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)
mkdir -p build
"$blood" build -o build/regent
# Read, not run: whatever is there may be anything.
if [ -L "$dir/regent" ] || { [ -e "$dir/regent" ] && ! grep -aq 'regent: named agents that message each other' "$dir/regent"; }; then
  echo "$dir/regent is another program: choose another directory, or remove it first" >&2
  exit 1
fi
new=$(mktemp "$dir/.regent.XXXXXX")
trap 'rm -f "$new"' EXIT
cat build/regent > "$new"
chmod 755 "$new"
# Renamed into place: a running regent keeps the file it started from.
mv -f "$new" "$dir/regent"
version=$("$dir/regent" --version)
echo "installed $version in $dir"
found=$(command -v regent || true)
[ "$found" = "$dir/regent" ] || echo "note: \`regent\` in this shell is ${found:-not found}: put $dir first on your PATH"
