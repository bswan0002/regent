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
case $root in "~/"*) root=$HOME/${root#"~/"} ;; esac

# What BIN/regent is now. The Node Regent's instructions linked it to the same directory.
command_is() {
  if [ -L "$bin/regent" ]; then
    case $(readlink "$bin/regent") in
      "$root/current/regent") echo ours; return ;;
      "$root/current/bin/regent.js") echo node; return ;;
    esac
  elif [ ! -e "$bin/regent" ]; then echo none; return; fi
  echo "refusing to replace $bin/regent" >&2
  return 1
}
quoted() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }

command_is > /dev/null
before=$(readlink "$root/current" || :)
# An agent of the Regent that this replaces is a stranger to the new one.
unset REGENT_THREAD_ID REGENT_RUN REGENT_AGENT REGENT_MESSAGE REGENT_HOOK_CREDENTIAL
cd "$(dirname "$0")/.."
commit=$(git rev-parse --verify HEAD)
scripts/dependencies.sh
scripts/build.sh
REGENT_INSTALL_DIR="$root" build/regent upgrade --no-restart --repo "$PWD" "$commit"
# The build took a while. Somebody may have put another command there.
was=$(command_is)
if [ "$was" = node ]; then rm "$bin/regent"; fi
if [ "$was" != ours ]; then ln -s "$root/current/regent" "$bin/regent"; fi
case $before in */lib/node_modules/regent)
  echo "The earlier Regent is still installed. Go back with:"
  echo "  regent daemon stop"
  echo "  ln -sfn $(quoted "$before") $(quoted "$root/current")"
  echo "  ln -sfn $(quoted "$root/current/bin/regent.js") $(quoted "$bin/regent")" ;;
esac
echo "Installed $commit at $bin/regent"
echo "Run regent init in your project, with $bin on your PATH."
