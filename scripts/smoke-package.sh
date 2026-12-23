#!/usr/bin/env bash
# Installs regent's tarball into a scratch npm prefix and runs it as a machine with no checkout
# would (#397): `env -i`, scratch home, state, and config, and no checkout on PATH. It then
# launches each Harness's Adapter from the install, and checks what `regent doctor` says of them
# before and after Claude's plugin is installed from the package (#398).
# Usage: scripts/smoke-package.sh [tarball [newer]]
#   tarball: default, the one `vp run build:package` left in dist/.
#   newer: a tarball of a newer version, installed over the first with a Daemon running from it:
#   the next command must move the Daemon to the newer build (#399), and Claude, which reads the
#   plugin in place, must still read the install's.
# A tarball of `vp run build:bun` holds one executable instead of JavaScript for Node. It runs the
# same checks, on a machine with no Node on PATH.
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
tools=$scratch/tools
mkdir -p "$scratch/home" "$scratch/work" "$tools"
node=$(node -p process.execPath)
if tar -tzf "$tarball" package/bin/regent >/dev/null 2>&1; then
  compiled=1
  machine_path="$prefix/bin:$tools:/usr/bin:/bin"
else
  compiled=
  machine_path="$prefix/bin:$tools:$(dirname "$node"):/usr/bin:/bin"
fi

# Runs a command as the machine with no checkout, adding the NAME=value arguments before it.
machine() { env -i HOME="$scratch/home" PATH="$machine_path" "$@"; }
regent() {
  (cd "$scratch/work" &&
    machine REGENT_STATE_DIR="$state" REGENT_CONFIG_DIR="$scratch/config" regent "$@")
}
fail() {
  echo "smoke: $*" >&2
  exit 1
}
daemon_pid() {
  local pid
  pid=$(node -p "require('$state/daemon.json').pid")
  # Asked each time: an upgrade can move a Node install to a compiled one.
  [ -x "$package/bin/regent" ] ||
    ps -o command= -p "$pid" | grep -qF -- "--max-semi-space-size=1 $package/src/daemon/main.js" ||
    fail "the installed daemon at pid $pid lacks the small heap flag"
  echo "$pid"
}
daemon_build() { regent daemon status --json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).build'; }
cleanup() {
  if [ -f "$state/daemon.json" ]; then regent daemon stop >/dev/null 2>&1 || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT

# Runs an MCP server as Claude Code and Codex do (stdio, a JSON-RPC message a line) and prints
# `<name> <version> <tool>...` from its `initialize` and `tools/list` answers.
MCP_PROBE='
const [command, ...args] = process.argv.slice(1);
const server = require("node:child_process").spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
const write = (message) => server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
setTimeout(() => { console.error(`${command}: no answer`); server.kill(); process.exit(1); }, 20000);
let buffer = "";
let info;
server.stdout.setEncoding("utf8").on("data", (chunk) => {
  buffer += chunk;
  for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) {
    const message = JSON.parse(buffer.slice(0, at));
    if (message.id === 1) {
      info = message.result.serverInfo;
      write({ method: "notifications/initialized" });
      write({ id: 2, method: "tools/list" });
    } else if (message.id === 2) {
      console.log([info.name, info.version, ...message.result.tools.map((tool) => tool.name)].join(" "));
      server.kill();
      process.exit(0);
    }
  }
});
write({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
'
# One field of one check in the last `regent doctor --json`.
doctor_field() {
  node -e 'const found = JSON.parse(process.argv[1]).checks.find((check) => check.id === process.argv[2]);
    console.log(found === undefined ? "missing" : (found[process.argv[3]] ?? ""))' "$doctor" "$1" "$2"
}

echo "smoke: installing $tarball into $prefix"
npm install --global --prefix "$prefix" --no-audit --no-fund "$tarball"
# Its real path, as regent reports it: macOS temp folders are under a symlink.
package=$(cd "$prefix/lib/node_modules/regent" && pwd -P)

ts_files=$(find "$package" -path "$package/node_modules" -prune -o -name '*.ts' -print)
[ -z "$ts_files" ] || fail "the package has .ts files: $ts_files"
# The SDK contains literal TypeScript examples. Check module specifiers only.
naming_ts=$(grep -rlE "(from|import|require) *[(]?['\"\`][^'\"\`]+\.tsx?['\"\`]" --include='*.js' "$package" || true)
[ -z "$naming_ts" ] || fail "these modules import a .ts file: $naming_ts"
[ ! -d "$package/node_modules" ] || fail "unexpected runtime dependencies"
grep -q '^=== react@' "$package/BUNDLED-LICENSES.txt" || fail "missing React licence"
if [ -n "$compiled" ]; then
  runtime=$package/bin/regent
  # Through a link, as a managed install's CLI on PATH is (docs/user/get-started/install.md).
  ln -s "$package/bin/regent.js" "$scratch/linked"
  [ "$(cd "$scratch/work" && PATH="$(dirname "$node"):$PATH" "$scratch/linked" --version)" = "$(regent --version)" ] ||
    fail "the installed bin/regent.js does not hand over to the executable"
else
  runtime=$node
  [ -s "$package/bin/regent.js.map" ] || fail "missing CLI source map"
fi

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

# Exercise Ink, including Yoga and React's production reconciler, in a real terminal.
machine TERM=xterm-256color REGENT_STATE_DIR="$state" REGENT_CONFIG_DIR="$scratch/config" python3 - <<'PYTHON'
import fcntl, os, pty, select, struct, subprocess, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
with subprocess.Popen(["regent", "tui"], stdin=slave, stdout=slave, stderr=slave) as tui:
    try:
        output = b""
        deadline = time.monotonic() + 20
        while b"commands" not in output:
            if tui.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError(output[-2000:])
            if select.select([master], [], [], .1)[0]:
                chunk = os.read(master, 65536)
                if b"\x1b[?u" in chunk:
                    os.write(master, b"\x1b[?0u")
                output += chunk
    finally:
        tui.terminate()
        try:
            tui.wait(5)
        except subprocess.TimeoutExpired:
            tui.kill()
PYTHON

regent daemon restart
second=$(daemon_pid)
[ "$second" != "$first" ] || fail "regent daemon restart left pid $first running"
! kill -0 "$first" 2>/dev/null || fail "the restarted Daemon's old pid $first is still alive"
regent daemon status

regent daemon stop
[ ! -f "$state/daemon.json" ] || fail "regent daemon stop left $state/daemon.json"
! kill -0 "$second" 2>/dev/null || fail "the stopped Daemon's pid $second is still alive"

# Each Adapter, launched from the install as its Harness launches it. A session regent launched
# has REGENT_THREAD; with no Daemon behind it, the Adapter starts and serves no tools.
thread_env=REGENT_THREAD=00000000-0000-0000-0000-000000000000
claude=$(machine "$thread_env" REGENT_NODE="$runtime" \
  REGENT_CHANNEL_SERVER="$package/src/adapters/claude/main.js" \
  "$node" -e "$MCP_PROBE" perl "$package/plugins/regent/channel/regent-channel.pl")
echo "smoke: Claude channel: $claude"
# The launcher's own quiet server answers as version 0; the channel server, as regent's build.
[[ $claude == "regent "* && $claude != "regent 0 "* && $claude != "regent 0" ]] ||
  fail "the plugin's launcher did not run the installed channel server: $claude"
codex=$(machine "$thread_env" "$node" -e "$MCP_PROBE" "$runtime" "$package/src/adapters/codex/main.js")
echo "smoke: Codex Adapter: $codex"
[[ $codex == "regent "* ]] || fail "the Codex Adapter did not start: $codex"
opencode=$(machine "$thread_env" "$node" -e "$MCP_PROBE" "$runtime" "$package/src/adapters/opencode/main.js")
echo "smoke: OpenCode Adapter: $opencode"
[[ $opencode == "regent "* ]] || fail "the OpenCode Adapter did not start: $opencode"
pi=$(machine "$thread_env" "$node" --input-type=module \
  -e 'console.log(typeof (await import(process.argv[1])).default)' \
  "$package/src/adapters/pi/extension.js")
[ "$pi" = function ] || fail "the pi extension's default export is a $pi, not a function"

# doctor checks a Harness's Adapter only when the Harness's CLI is on PATH; these stand in.
fake_cli() {
  printf '#!/bin/sh\necho "%s"\n' "$2" >"$tools/$1"
  chmod +x "$tools/$1"
}
fake_cli claude "2.1.336 (Claude Code)"
fake_cli pi 0.84.4
fake_cli codex "codex-cli 0.172.0"
fake_cli opencode "opencode v2.4.6"
doctor=$(regent doctor --json) || true
fix=$(doctor_field claude-plugin fix)
[ "$fix" = "claude plugin marketplace add \"$package\" && claude plugin install regent@regent" ] ||
  fail "doctor's plugin fix does not install the plugin from the package: $fix"
checkout_fixes=$(node -e 'for (const check of JSON.parse(process.argv[1]).checks)
  if (/\bgit -C\b|\bgit pull\b|checkout/.test(check.fix ?? "")) console.log(`${check.id}: ${check.fix}`)' "$doctor")
[ -z "$checkout_fixes" ] || fail "doctor's fixes name git or a checkout: $checkout_fixes"

# What `claude plugin marketplace add "$package"` and `claude plugin install regent@regent`
# record, as Claude Code 2.1.336 writes it: a local marketplace, whose plugin Claude reads in place.
claude_plugins=$scratch/home/.claude/plugins
mkdir -p "$claude_plugins"
printf '{"regent": {"source": {"source": "directory", "path": "%s"}, "installLocation": "%s"}}\n' \
  "$package" "$package" >"$claude_plugins/known_marketplaces.json"
printf '{"version": 2, "plugins": {"regent@regent": [{"scope": "user", "installPath": "%s", "version": "0.0.0"}]}}\n' \
  "$claude_plugins/cache/regent/regent/0.0.0" >"$claude_plugins/installed_plugins.json"
echo '{"enabledPlugins": {"regent@regent": true}}' >"$scratch/home/.claude/settings.json"
doctor=$(regent doctor --json) || true
for id in claude-plugin adapter channel pi-extension codex-adapter; do
  [ "$(doctor_field "$id" status)" = ok ] ||
    fail "doctor's $id check is not ok from the install: $(doctor_field "$id" summary)"
done

if [ -n "$newer" ]; then
  regent list
  old=$(daemon_pid)
  echo "smoke: upgrading to $newer over the Daemon at pid $old"
  npm install --global --prefix "$prefix" --no-audit --no-fund "$newer"
  upgraded=$(node -p "require('$package/package.json').version")
  [ "$upgraded" != "$version" ] || fail "the newer tarball has the same version, $version"
  regent list
  upgraded_pid=$(daemon_pid)
  [ "$upgraded_pid" != "$old" ] || fail "the upgrade left the Daemon of $version (pid $old) running"
  ! kill -0 "$old" 2>/dev/null || fail "the upgraded Daemon's old pid $old is still alive"
  [ "$(daemon_build)" = "$upgraded" ] || fail "the Daemon reports build $(daemon_build), not $upgraded"
  regent daemon status
  doctor=$(regent doctor --json) || true
  [ "$(doctor_field adapter status)" = ok ] ||
    fail "after the upgrade, doctor's adapter check is not ok: $(doctor_field adapter summary)"
  regent daemon stop
fi

echo "smoke: ok"
