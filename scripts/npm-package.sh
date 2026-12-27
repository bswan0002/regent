#!/bin/sh
# Builds what a release carries: one npm tarball with the programs for every platform.
#   scripts/npm-package.sh VERSION DIR            DIR/regent-VERSION.tgz, from macOS arm64 or Linux x86-64
#   scripts/npm-package.sh VERSION DIR PROGRAM    builds nothing: this built regent, for this machine alone
# DIR must be new. A tag's leading v is not part of its version.
set -eu
[ $# -eq 2 ] || [ $# -eq 3 ] || { echo "usage: scripts/npm-package.sh VERSION DIR [PROGRAM]" >&2; exit 2; }
version=${1#v}
program=
[ $# -eq 2 ] || program=$(cd "$(dirname "$3")" && pwd)/$(basename "$3")
id='(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
n='(0|[1-9][0-9]*)'
case $version in 0.0.0-local*) version="" ;; esac
[ "$(printf '%s\n' "$version" | grep -cxE "$n\.$n\.$n(-$id(\.$id)*)?")" = 1 ] ||
  { echo "$1 is not a release's version, such as 1.2.3 or 1.2.3-rc.1" >&2; exit 2; }
mkdir "$2"
out=$(cd "$2" && pwd)
cd "$(dirname "$0")/.."
blood=$(scripts/blood.sh)

package=$out/package
mkdir -p "$package/bin"
scripts/assets.sh "$package"
rm "$package/package-lock.json"
VERSION=$version node -e '
  const manifest = { ...require("./packaging/package.json"), version: process.env.VERSION, dependencies: require("./package.json").dependencies }
  require("node:fs").writeFileSync(process.argv[1], JSON.stringify(manifest, null, 2) + "\n")' "$package/package.json"
cp packaging/regent "$package/bin/"
cp LICENSE THIRD_PARTY_NOTICES.md "$package/"
# Parts of Blood's libraries are in the programs.
toolchain=$(dirname "$(readlink -f "$blood")")
mkdir -p "$package/licenses/blood"
cp "$toolchain/LICENSE" "$toolchain/THIRD-PARTY-NOTICES.md" "$toolchain/UNICODE-LICENSE.txt" "$package/licenses/blood/"

stamp() { printf '%s\n' "$version" > "$package/$1/regent.version"; }
if [ -n "$program" ]; then
  host=$(uname -sm | sed 's/Darwin arm64/darwin-arm64/; s/Linux x86_64/linux-x64/; s/Linux aarch64/linux-arm64/')
  mkdir "$package/$host"
  cp "$program" "$package/$host/regent"
  stamp "$host"
else
  ZIG=$(scripts/zig.sh)
  export ZIG ZIG_GLOBAL_CACHE_DIR="$PWD/.blood/zig/cache"
  scripts/dependencies.sh
  for pair in darwin-arm64=arm64-apple-macosx15.0 linux-x64=x86_64-unknown-linux-gnu linux-arm64=aarch64-unknown-linux-gnu; do
    mkdir "$package/${pair%%=*}"
    BLOOD_CC=$PWD/scripts/link.sh "$blood" build --target "${pair#*=}" -o "$package/${pair%%=*}/regent"
    stamp "${pair%%=*}"
  done
fi
[ "$("$package/bin/regent" --version)" = "regent $version" ] || { echo "the program does not report $version" >&2; exit 1; }
(cd "$package" && npm pack --silent --pack-destination "$out")
ls -l "$out/regent-$version.tgz"
