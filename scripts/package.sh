#!/bin/sh
# Make a self-contained build for this machine in a NEW staging directory, with
# no symlinks into the checkout or the developer's node_modules. `regent upgrade`
# runs this. Without a directory, make what a release carries in build/release, and try it.
set -eu
if [ $# -eq 0 ]; then
  cd "$(dirname "$0")/.."
  rm -rf build/release
  mkdir -p build
  scripts/npm-package.sh 0.0.0-dev build/release
  exec scripts/smoke-npm-package.sh build/release/regent-0.0.0-dev.tgz
fi
out=$1
case $out in /*) ;; *) echo "expected an absolute output directory" >&2; exit 2;; esac
mkdir -m 700 "$out"
cd "$(dirname "$0")/.."
scripts/build.sh
cp build/regent build/regent.version "$out/"
scripts/assets.sh "$out"
"$out/regent" --version
