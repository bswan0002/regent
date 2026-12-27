#!/bin/sh
# Prints the directory that every checkout shares, for the pinned tools and the lock of scripts/check.sh.
set -eu
dir=${XDG_CACHE_HOME:-$HOME/.cache}/regent-dev
mkdir -p "$dir"
echo "$dir"
