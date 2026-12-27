#!/bin/sh
# Installs the commit that is checked out where `regent upgrade` keeps its builds, and links `regent`.
#   scripts/install.sh [BIN]     BIN is a directory on PATH, by default ~/.local/bin
# The builds go to $REGENT_INSTALL_DIR, by default $XDG_DATA_HOME/regent or ~/.local/share/regent.
# It starts and stops no daemon, and the installed build does not need the checkout.
set -eu
case ${1:-} in -*) echo "usage: scripts/install.sh [BIN]" >&2; exit 2;; esac
bin=${1:-$HOME/.local/bin}
mkdir -p "$bin"
bin=$(cd "$bin" && pwd -P)
root=${REGENT_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/regent}
if [ -e "$bin/regent" ] || [ -L "$bin/regent" ]; then
  # The second is the link that the Node Regent's instructions made to the same directory.
  case $(readlink "$bin/regent" || :) in
    "$root/current/regent" | "$root/current/bin/regent.js") ;;
    *) echo "refusing to replace $bin/regent" >&2; exit 1 ;;
  esac
fi
# An agent of the Regent that this replaces is a stranger to the new one.
unset REGENT_THREAD_ID REGENT_RUN REGENT_AGENT REGENT_MESSAGE REGENT_HOOK_CREDENTIAL
cd "$(dirname "$0")/.."
commit=$(git rev-parse --verify HEAD)
scripts/dependencies.sh
scripts/build.sh
REGENT_INSTALL_DIR="$root" build/regent upgrade --no-restart --repo "$PWD" "$commit"
ln -sfn "$root/current/regent" "$bin/regent"
echo "Installed $commit at $bin/regent"
echo "Run regent init in your project, with $bin on your PATH."
