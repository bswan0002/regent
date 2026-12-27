#!/bin/sh
# Builds build/regent and stamps its version. The first run fetches what the build is pinned to.
#   scripts/build.sh          as released
#   scripts/build.sh --dev    less optimized, and quicker to build
set -eu
case ${1:-} in "" | --dev) ;; *) echo "usage: scripts/build.sh [--dev]" >&2; exit 2 ;; esac
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)
scripts/dependencies.sh
# A checkout's program finds the Claude Agent SDK here. What `regent upgrade` builds has a version, and
# scripts/assets.sh gives it its own.
if [ -z "${REGENT_BUILD_VERSION:-}" ]; then scripts/modules.sh; fi
mkdir -p build
"$blood" build "$@" -o build/regent
# An exported source tree may be given a release version.
version=${REGENT_BUILD_VERSION:-}
if [ -z "$version" ]; then
  if [ -e .git ] && info=$(git log -1 --format='%ct+%h' HEAD 2>/dev/null); then
    version="0.0.0-local.$info"
  else
    version=0.0.0-local
  fi
fi
printf '%s\n' "$version" > build/regent.version
