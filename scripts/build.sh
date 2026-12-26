#!/bin/sh
# Stamp a build once. An exported source tree may be given a release version.
set -eu
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)
mkdir -p build
"$blood" build -o build/regent
version=${REGENT_BUILD_VERSION:-}
if [ -z "$version" ]; then
  if [ -e .git ] && info=$(git log -1 --format='%ct+%h' HEAD 2>/dev/null); then
    version="0.0.0-local.$info"
  else
    version=0.0.0-local
  fi
fi
printf '%s\n' "$version" > build/regent.version
