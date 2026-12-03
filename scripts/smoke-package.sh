#!/usr/bin/env bash
# Installs regent's tarball into a scratch npm prefix and runs it as a machine with no checkout
# would (#397): `env -i`, scratch home, state, and config, and no checkout on PATH.
# Usage: scripts/smoke-package.sh [tarball [newer]]
#   tarball: default, the one `vp run build:package` left in dist/.
#   newer: a tarball of a newer version, installed over the first with a Daemon running from it:
#   the next command must move the Daemon to the newer build (#399).
# Deviation from t3code's `scripts/smoke-cli-archive.ts`, an Effect program: this runs only
# shell commands against the install, and imports nothing from the checkout it must not use.
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
tarball=${1:-$(ls "$repo"/dist/regent-*.tgz 2>/dev/null | head -n 1)}
[ -f "$tarball" ] || { echo "smoke: no tarball; run \`vp run build:package\` first" >&2; exit 1; }
absolute() { echo "$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; }
tarball=$(absolute "$tarball")
newer=${2:-}
if [ -n "$newer" ]; then
  [ -f "$newer" ] || { echo "smoke: no tarball at $newer" >&2; exit 1; }
  newer=$(absolute "$newer")
fi

scratch=$(mktemp -d)
prefix=$scratch/prefix
state=$scratch/state
mkdir -p "$scratch/home" "$scratch/work"
node_dir=$(dirname "$(node -p process.execPath)")

regent() {
  (cd "$scratch/work" && env -i HOME="$scratch/home" PATH="$prefix/bin:$node_dir:/usr/bin:/bin" \
    REGENT_STATE_DIR="$state" REGENT_CONFIG_DIR="$scratch/config" regent "$@")
}
fail() {
  echo "smoke: $*" >&2
  exit 1
}
daemon_pid() { node -p "require('$state/daemon.json').pid"; }
daemon_build() { regent daemon status --json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).build'; }
cleanup() {
  if [ -f "$state/daemon.json" ]; then regent daemon stop >/dev/null 2>&1 || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT

echo "smoke: installing $tarball into $prefix"
npm install --global --prefix "$prefix" --no-audit --no-fund "$tarball"
package=$prefix/lib/node_modules/regent

ts_files=$(find "$package" -path "$package/node_modules" -prune -o -name '*.ts' -print)
[ -z "$ts_files" ] || fail "the package has .ts files: $ts_files"
naming_ts=$(grep -rlE '\.tsx?\b' --include='*.js' --exclude-dir=node_modules "$package" || true)
[ -z "$naming_ts" ] || fail "these modules name a .ts file: $naming_ts"

regent --help >/dev/null || fail "regent --help failed"
# doctor exits 1 when a check fails, as Rex's will on a CI runner; it must still report.
doctor=$(regent doctor 2>&1) || true
echo "$doctor"
grep -q '^ok *node:' <<<"$doctor" || fail "regent doctor did not report"

regent list
first=$(daemon_pid)
ps -o command= -p "$first" | grep -qF "$package/src/daemon/main.js" ||
  fail "the Daemon (pid $first) does not run from the install: $(ps -o command= -p "$first")"
regent daemon status
version=$(node -p "require('$package/package.json').version")
[ "$(daemon_build)" = "$version" ] || fail "the Daemon reports build $(daemon_build), not the stamped version $version"

regent daemon restart
second=$(daemon_pid)
[ "$second" != "$first" ] || fail "regent daemon restart left pid $first running"
! kill -0 "$first" 2>/dev/null || fail "the restarted Daemon's old pid $first is still alive"
regent daemon status

regent daemon stop
[ ! -f "$state/daemon.json" ] || fail "regent daemon stop left $state/daemon.json"
! kill -0 "$second" 2>/dev/null || fail "the stopped Daemon's pid $second is still alive"

if [ -n "$newer" ]; then
  regent list
  old=$(daemon_pid)
  echo "smoke: upgrading to $newer over the Daemon at pid $old"
  npm install --global --prefix "$prefix" --no-audit --no-fund "$newer"
  upgraded=$(node -p "require('$package/package.json').version")
  [ "$upgraded" != "$version" ] || fail "the newer tarball has the same version, $version"
  regent list
  [ "$(daemon_pid)" != "$old" ] || fail "the upgrade left the Daemon of $version (pid $old) running"
  ! kill -0 "$old" 2>/dev/null || fail "the upgraded Daemon's old pid $old is still alive"
  [ "$(daemon_build)" = "$upgraded" ] || fail "the Daemon reports build $(daemon_build), not $upgraded"
  regent daemon status
  regent daemon stop
fi

echo "smoke: ok"
