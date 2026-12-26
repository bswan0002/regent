#!/bin/sh
# Make a self-contained build for this machine in a NEW staging directory, with
# no symlinks into the checkout or the developer's node_modules. `regent upgrade`
# runs this. scripts/npm-package.sh makes what a release carries.
set -eu
out=${1:?usage: scripts/package.sh ABSOLUTE_OUTPUT_DIRECTORY}
case $out in /*) ;; *) echo "expected an absolute output directory" >&2; exit 2;; esac
mkdir -m 700 "$out"
cd "$(dirname "$0")/.."
scripts/dependencies.sh
scripts/build.sh
cp build/regent build/regent.version "$out/"
scripts/assets.sh "$out"
"$out/regent" --version
