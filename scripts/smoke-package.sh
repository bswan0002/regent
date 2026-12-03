#!/usr/bin/env bash
# Installs regent's tarball into a scratch npm prefix and runs it there, as a machine with no
# checkout would (#397). Every regent command runs under `env -i`, from a scratch directory, with
# scratch home, state, and config directories, and a PATH of the prefix, Node, and the system.
#
# Usage: scripts/smoke-package.sh [tarball]   (default: dist/regent-*.tgz, from `vp run build:package`)
#
# Checks: the package holds no `.ts` file and no `.js` file in it names one; `regent --help` and
# `regent doctor` run; the first command needing the Daemon starts one from the installed copy;
# `regent daemon status`, `restart`, and `stop` work. The Daemon is stopped through regent only.
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
tarball=${1:-$(ls "$repo"/dist/regent-*.tgz 2>/dev/null | head -n 1)}
[ -f "$tarball" ] || { echo "smoke: no tarball; run \`vp run build:package\` first" >&2; exit 1; }
tarball=$(cd "$(dirname "$tarball")" && pwd)/$(basename "$tarball")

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

regent daemon restart
second=$(daemon_pid)
[ "$second" != "$first" ] || fail "regent daemon restart left pid $first running"
! kill -0 "$first" 2>/dev/null || fail "the restarted Daemon's old pid $first is still alive"
regent daemon status

regent daemon stop
[ ! -f "$state/daemon.json" ] || fail "regent daemon stop left $state/daemon.json"
! kill -0 "$second" 2>/dev/null || fail "the stopped Daemon's pid $second is still alive"

echo "smoke: ok"
