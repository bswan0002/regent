#!/bin/sh
# Puts the pinned Blood compiler in $BLOOD_ROOT (default: a cache for every checkout) and prints its path.
# A `blood` of that version on PATH is used as it is. The archive must match the checksum below.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
version=$(cat "$here/.blood-version")
if [ "$(blood --version 2> /dev/null | grep -o '[0-9][0-9.]*' | head -n 1)" = "$version" ]; then command -v blood; exit; fi

root=${BLOOD_ROOT:-$("$here/scripts/cache.sh")/blood}/$version
if [ -x "$root/blood" ]; then echo "$root/blood"; exit; fi
case $(uname -sm) in
  "Darwin arm64") host=macos-arm64 sum=092cfc0b1a1b47b59e237d0ccf419a0c39ccc57e2f88b348fea947490574fac7 ;;
  "Linux x86_64") host=linux-x86_64 sum=e17a873659d8efbc8b772a50fdfda5d4caa34918f03d69b7bbc519028aceda94 ;;
  "Linux aarch64") host=linux-arm64 sum=668b100fa33ad18a6ecd06977bf758c0c24eccdcdf2ea8f813d37d83c7f483d9 ;;
  *) echo "Blood has no build for $(uname -sm)" >&2; exit 1 ;;
esac
mkdir -p "$(dirname "$root")"
tmp=$(mktemp -d "$(dirname "$root")/get.XXXXXX")
trap 'chmod -R u+w "$tmp" 2> /dev/null; rm -rf "$tmp"' EXIT
curl -fsSL "https://github.com/anomalyco/blood/releases/download/v$version/blood-$version-$host.tar.gz" -o "$tmp/blood.tar.gz"
if command -v sha256sum > /dev/null; then got=$(sha256sum "$tmp/blood.tar.gz"); else got=$(shasum -a 256 "$tmp/blood.tar.gz"); fi
if [ "${got%% *}" != "$sum" ]; then echo "Blood's archive does not match its checksum" >&2; exit 1; fi
mkdir "$tmp/blood"
tar -xzf "$tmp/blood.tar.gz" -C "$tmp/blood"
# Another checkout may have been quicker. Then this fails, as its `blood` is in the way.
mv "$tmp/blood" "$root" 2> /dev/null || [ -x "$root/blood" ]
echo "$root/blood"
