#!/bin/sh
# Bootstrap a committed checkout into a directory chosen by its owner.
# Only the binary symlink is placed on PATH. Does not restart any daemon.
set -eu
[ "$#" -eq 1 ] || { echo "usage: scripts/install.sh DIR" >&2; exit 2; }
case $1 in ""|/|-*) echo "choose a directory for the regent command" >&2; exit 2;; esac
mkdir -p "$1"
bin=$(cd "$1" && pwd -P)
link=.regent-builds/current/regent
if [ -e "$bin/regent" ] || [ -L "$bin/regent" ]; then
  [ "$(readlink "$bin/regent" || :)" = "$link" ] || { echo "refusing to replace $bin/regent" >&2; exit 1; }
fi
cd "$(dirname "$0")/.."
commit=$(git rev-parse --verify HEAD)
scripts/dependencies.sh
scripts/build.sh
REGENT_INSTALL_DIR="$bin/.regent-builds" build/regent upgrade --no-restart --repo "$PWD" "$commit"
if [ ! -L "$bin/regent" ]; then ln -s "$link" "$bin/regent"; fi
echo "Installed $commit at $bin/regent"
echo "Run $bin/regent init in your project."
