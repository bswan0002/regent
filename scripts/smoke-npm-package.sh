#!/bin/sh
# Installs a tarball of scripts/npm-package.sh as a user would, and runs it.
#   scripts/smoke-npm-package.sh DIR/regent-VERSION.tgz
# Everything is in a scratch directory: npm's prefix and cache, HOME, and Regent's home. Only the
# tools named below are on PATH, so it also fails when an install needs a compiler or the checkout.
set -eu
tarball=$(cd "$(dirname "${1:?usage: scripts/smoke-npm-package.sh TARBALL}")" && pwd)/$(basename "$1")
[ -f "$tarball" ] || { echo "no tarball at $tarball" >&2; exit 1; }
scratch=$(mktemp -d "${TMPDIR:-/tmp}/regent-smoke.XXXXXX")
scratch=$(cd "$scratch" && pwd -P)
prefix=$scratch/prefix
mkdir "$scratch/home" "$scratch/work" "$scratch/tools" "$scratch/next"

node=$(node -p process.execPath)
ln -s "$node" "$scratch/tools/node"
for tool in sh env cat grep sed sleep tr uname readlink ps git; do ln -s "$(command -v $tool)" "$scratch/tools/$tool"; done
# Doctor checks a harness's files only when the harness is there.
for fake in "claude 2.1.358 (Claude Code)" "pi 1.11.0"; do
  printf '#!/bin/sh\necho "%s"\n' "${fake#* }" > "$scratch/tools/${fake%% *}"
  chmod +x "$scratch/tools/${fake%% *}"
done

# REGENT_REX keeps Regent from finding and starting the Rex installed in /Applications.
machine() { env -i HOME="$scratch/home" TMPDIR="$scratch" SHELL=/bin/sh REGENT_REX="$scratch/no-rex" PATH="$prefix/bin:$scratch/tools" "$@"; }
regent() { (cd "$scratch/work" && machine REGENT_HOME="$scratch/store" REGENT_CONFIG_DIR="$scratch/config" regent "$@"); }
# The npm beside the real Node: a version manager's shim would fetch a Node for the new HOME.
npm_() { (cd "$scratch/work" && env -i HOME="$scratch/home" PATH="$(dirname "$node"):/usr/bin:/bin" npm "$@" --global --prefix "$prefix" --cache "$scratch/npm" --no-audit --no-fund --loglevel=error); }
fail() { echo "smoke: $*" >&2; exit 1; }
has() { case $2 in *"$3"*) ;; *) fail "$1: expected [$3] in [$2]" ;; esac; }
clean() {
  [ ! -x "$prefix/bin/regent" ] || regent daemon stop > /dev/null 2>&1 || :
  rm -rf "$scratch"
}
trap clean EXIT

npm_ install "$tarball"
package=$prefix/lib/node_modules/regent
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$package/package.json")
[ "$(regent --version)" = "regent $version" ] || fail "--version says $(regent --version), not $version"
# The SDK names a 200 MB copy of Claude Code for each platform. Regent runs the user's own.
[ "$(ls "$package/node_modules/@anthropic-ai")" = claude-agent-sdk ] || fail "npm fetched more than the tarball holds"
machine node --input-type=module -e 'await import(process.argv[1])' "$package/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"

# A turn, through a daemon, a host and a worker of the installed program.
regent new shout -- tr a-z A-Z > /dev/null
[ "$(regent send shout hello --wait)" = HELLO ] || fail "a command Thread did not answer"
has "daemon version" "$(regent daemon status --json)" "\"version\":\"$version\",\"build\":\"$version\""
pid=$(regent daemon status --json | sed 's/^{"pid":\([0-9]*\),.*/\1/')
has "daemon program" "$(ps -o command= -p "$pid")" "$package/"
doctor=$(regent doctor 2>&1) || : # It has no project or sign-in to pass with.
for check in claude-host claude-sdk channel pi-extension; do has doctor "$doctor" "ok $check  $package/"; done

# Installing a newer version lets a running turn end, then moves the daemon to it and keeps the state.
tar -xzf "$tarball" -C "$scratch/next"
newer=999.0.0
sed "s/^  \"version\": .*/  \"version\": \"$newer\",/" "$package/package.json" > "$scratch/next/package/package.json"
for stamp in "$scratch"/next/package/*/regent.version; do echo $newer > "$stamp"; done
tar -czf "$scratch/newer.tgz" -C "$scratch/next" package
regent new other -- tr a-z A-Z > /dev/null
regent new slow -- sh -c 'until [ -e "$0" ]; do sleep 0.1; done; tr a-z A-Z' "$scratch/go" > /dev/null
busy=$(regent send slow during --ask)
npm_ install "$scratch/newer.tgz"
# The old daemon has the turn, so it must still find the program to start another Thread with.
meanwhile=$(regent send other meanwhile --ask 2> /dev/null)
[ "$(regent wait "$meanwhile" --timeout 60s 2> "$scratch/busy")" = MEANWHILE ] || fail "a busy daemon could not start a Thread after the upgrade"
has "a busy daemon" "$(cat "$scratch/busy")" "daemon is busy on $version"
: > "$scratch/go"
[ "$(regent wait "$busy" --timeout 60s 2> /dev/null)" = DURING ] || fail "the upgrade lost a running turn"
[ "$(regent send shout again --wait)" = AGAIN ] || fail "the Thread is gone after the upgrade"
has "upgraded daemon" "$(regent daemon status --json)" "\"build\":\"$newer\""

regent daemon stop > /dev/null
npm_ uninstall regent
[ ! -e "$prefix/bin/regent" ] || fail "npm uninstall left the command"
[ -f "$scratch/store/regent.db" ] || fail "npm uninstall took the state"
echo "smoke: regent $version works on $(uname -sm)"
