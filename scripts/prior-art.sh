#!/bin/sh
# Clones the projects regent learns from into .repos/, each at one commit, to read and never edit.
set -eu
cd "$(dirname "$0")/.."
get() {
  dir=.repos/$1
  [ "$(git -C "$dir" rev-parse HEAD 2> /dev/null)" = "$3" ] && return
  mkdir -p "$dir"
  [ -d "$dir/.git" ] || git -C "$dir" init -q
  # Their CLAUDE.md and .claude would load as instructions for whoever reads the code.
  git -C "$dir" sparse-checkout set --no-cone '/*' '!CLAUDE.md' '!.claude/' '!/.repos/'
  git -C "$dir" fetch -q --depth=1 --filter=blob:none "$2" "$3"
  git -C "$dir" -c remote.origin.url="$2" -c remote.origin.promisor=true checkout -q --detach "$3"
}
get t3code https://github.com/pingdotgg/t3code.git 73c1866fc8ff6106457c73ac6e3c21d659e33304
get opencode https://github.com/anomalyco/opencode.git 5b98f6f4ca3a928824fd489440b49a688b6d8090
get worktrunk https://github.com/max-sixty/worktrunk.git 00913fa6c4f5d61cd2ce577929489514c6728f6b
ls .repos
