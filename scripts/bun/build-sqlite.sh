#!/usr/bin/env bash
# Builds the libsqlite3.dylib the compiled package ships for macOS, where Bun would otherwise load
# the system's SQLite, which has the WAL-reset corruption bug (docs/research/bun-aot.md).
# The source is the release Node 24.23.0 bundles, with Node's own compile options (deps/sqlite/sqlite.gyp).
# Usage: scripts/bun/build-sqlite.sh <output.dylib>
set -euo pipefail

version=3540100
sha256=0a9c8e34352dad46006aa82836d5383bff9dc6bc9ce5a60553c05aa30e6ad1f9
output=$1
cache=${XDG_CACHE_HOME:-$HOME/.cache}/regent-build
archive=$cache/sqlite-amalgamation-$version.zip

mkdir -p "$cache" "$(dirname "$output")"
if ! echo "$sha256  $archive" | shasum -a 256 -c - >/dev/null 2>&1; then
  curl -fsSL --retry 3 "https://sqlite.org/2026/sqlite-amalgamation-$version.zip" -o "$archive"
  echo "$sha256  $archive" | shasum -a 256 -c - >/dev/null
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
unzip -q "$archive" -d "$work"
cc -O2 -dynamiclib -mmacosx-version-min=13.0 \
  -install_name @rpath/libsqlite3.dylib \
  -DSQLITE_DEFAULT_MEMSTATUS=0 \
  -DSQLITE_ENABLE_COLUMN_METADATA \
  -DSQLITE_ENABLE_DBSTAT_VTAB \
  -DSQLITE_ENABLE_FTS3 \
  -DSQLITE_ENABLE_FTS3_PARENTHESIS \
  -DSQLITE_ENABLE_FTS5 \
  -DSQLITE_ENABLE_GEOPOLY \
  -DSQLITE_ENABLE_MATH_FUNCTIONS \
  -DSQLITE_ENABLE_PERCENTILE \
  -DSQLITE_ENABLE_PREUPDATE_HOOK \
  -DSQLITE_ENABLE_RBU \
  -DSQLITE_ENABLE_RTREE \
  -DSQLITE_ENABLE_SESSION \
  -o "$output" "$work/sqlite-amalgamation-$version/sqlite3.c"
strip -x "$output"
codesign --force --sign - "$output"
