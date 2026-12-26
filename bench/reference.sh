#!/bin/sh
# Builds the Node Regent that bench/run.py compares against, in a NEW directory of its own:
# a clone of the pinned commit, its npm package, and that package installed under DIR/install.
#   bench/reference.sh ABSOLUTE_DIRECTORY
set -eu
commit=83eeed60ff7321e245ab2900202a2fda2dc05ef0
out=${1:?usage: bench/reference.sh ABSOLUTE_DIRECTORY}
case $out in /*) ;; *) echo "expected an absolute directory" >&2; exit 2;; esac
repo=$(cd "$(dirname "$0")/.." && pwd)
mkdir "$out"
git clone -q --shared --no-checkout "$repo" "$out/source"
cd "$out/source"
git checkout -q --detach "$commit"
# --ignore-scripts: `prepare` sets up hooks for people who work on that checkout.
pnpm install --frozen-lockfile --ignore-scripts
node_modules/.bin/vp run build:package
mkdir "$out/install"
npm install --prefix "$out/install" --ignore-scripts --no-audit --no-fund ./dist/regent-*.tgz
echo "$out/install/node_modules/regent"
