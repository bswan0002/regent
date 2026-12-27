"""Switch real Regent binaries built by a local, throw-away Git project."""
import fcntl
import json
import os
from pathlib import Path
import shlex
import subprocess
import time
from scratch import cli, config, git, home, read, repo, run, until

source = repo(home / "private source")
install = home / "private install"
os.environ.update(REGENT_INSTALL_DIR=str(install), REGENT_DAEMON_IDLE_SECONDS="90")
versions = install / "versions"
active = install / "current"
assert not install.exists() and home in install.parents
root = Path(__file__).resolve().parents[1]
(source / "scripts").mkdir()
build = source / "scripts/package.sh"
fixture = f"""set -eu
test -z "${{REGENT_THREAD_ID:-}}${{REGENT_RUN:-}}${{REGENT_AGENT:-}}"
root={shlex.quote(str(root))}
mkdir -p "$1/adapters" "$1/.claude-plugin" "$1/plugins/regent/hooks"
cp {shlex.quote(str(cli))} "$1/regent"
echo "$REGENT_BUILD_VERSION" > "$1/regent.version"
cp "$root"/adapters/claude.mjs "$root"/adapters/pi.ts "$1/adapters/"
cp "$root"/.claude-plugin/marketplace.json "$1/.claude-plugin/"
cp "$root"/plugins/regent/hooks/launch.sh "$1/plugins/regent/hooks/"
"""


def commit(title, script=fixture):
    build.write_text(script)
    (source / "sample").write_text(title)
    git(source, "add", "scripts/package.sh", "sample")
    git(source, "commit", "-m", title)
    return git(source, "rev-parse", "HEAD")


def upgrade(*args, cwd=home, **opts):
    return read("upgrade", *args, "--repo", str(source), cwd=cwd, timeout=35, **opts)


def current():
    return active.resolve(strict=True).name


one = commit("first")
git(source, "tag", "first-release")
add = upgrade("first-release", env=dict(GIT_DIR=str(home/"bogus")))
assert add["built"] and add["to"] == one and current() == one, add
assert json.loads((install/"restart.json").read_text())["current"]["build"].startswith(one[:12])
assert read("daemon", "status")["build"].startswith(one[:12])
assert not run("upgrade", "--keep", "0", fail=True).startswith("Built")
assert "unexpected" in run("upgrade", "--repo", str(source), "--", "--bad", fail=True)
assert "no commit" in run("upgrade", "--repo", str(source), "missing", fail=True)
assert "--yes" in run("uninstall", fail=True)
assert "unidentified" in run("uninstall", "--yes", env={"REGENT_RUN": "one-variable"}, fail=True)
assert "in use" in run("uninstall", "-y", fail=True)
assert current() == one

with (install / "upgrade.lock").open("r+") as gate:
    fcntl.flock(gate, fcntl.LOCK_EX)
    assert "another upgrade" in run("upgrade", one, fail=True)

# A running terminal pins the version even with a tiny retention count.
run("new", "manual", "-H", "none")
watch = subprocess.Popen([active/"regent", "list", "--json", "--watch"], cwd=home, text=True, stdout=subprocess.PIPE)
try:
    assert json.loads(watch.stdout.readline())[0]["name"] == "manual"
    two = commit("second")
    assert upgrade("--keep", "1")["to"] == two and current() == two
    assert (versions/one).is_dir()
    three = commit("third")
    moved = upgrade("main", "--keep", "1")
    assert moved["to"] == three and one in moved["protected"], moved
    assert (versions/two).is_dir()
finally:
    if watch.poll() is None:
        watch.terminate()
        watch.wait(timeout=5)
    watch.stdout.close()

# The previous build is retained for rollback, even with --keep 1.
back = read("upgrade", two[:12], "--repo", str(home/"no network"), "--keep", "1")
assert not back["built"] and current() == two and one in back["pruned"], back
assert (versions/three).is_dir() and not (versions/one).exists()
assert read("show", "manual")["name"] == "manual"
bad = commit("cannot build", "exit 17\n")
assert "failed" in run("upgrade", bad, "--repo", str(source), fail=True)
assert current() == two and not (versions/bad).exists()
assert not list(install.glob(".stage-*"))
refused = commit("restart refuses", fixture + """
rm "$1/regent"
printf '%s\\n' '#!/bin/sh' 'echo "{\\"error\\":\\"cannot restart\\"}"' 'exit 2' > "$1/regent"
chmod +x "$1/regent"
""")
rollback = upgrade(refused, "--keep", "1", fail=True)
assert rollback["reverted"] and rollback["error"] and current() == two, rollback
assert (versions/three).is_dir() and (versions/refused).is_dir()

# A running, authenticated command agent can switch back to a known build.
# Its own host must survive the switch and write the answer exactly once.
run("new", "switcher", "--", "/bin/sh", "-c",
    'cat >/dev/null; "$REGENT_CLI" upgrade --json --keep 1 ' + three)
mid = run("send", "switcher", "upgrade", "--ask")
reply = json.loads(run("wait", mid, "--timeout", "20", timeout=24))
assert reply["to"] == three and not reply["error"] and current() == three, reply
assert read("daemon", "status")["build"].startswith(three[:12])
assert read("show", mid)["attempts"] == 0
assert not (versions/refused).exists()
assert not (home/"regent").exists()
upgrade(two)

# Unrecognized directories and link targets are never removed.
foreign = "f"*40
(versions / foreign).mkdir()
(versions / foreign / "keep").touch()
active.unlink()
active.symlink_to(f"versions/{foreign}")
assert "unknown" in run("upgrade", two, fail=True)
active.unlink()
active.symlink_to("versions/"+two)

# A damaged socket is not evidence that the previous builds are free.
locator = home / "endpoint"
sock = Path(locator.read_text()) if locator.exists() else home / "api.sock"
aside = sock.with_suffix(".aside")
sock.rename(aside)
try:
    assert "active" in upgrade(three, "--keep", "1", "--no-restart")["skipped"]
finally:
    aside.rename(sock)
assert (versions/two).is_dir()
run("daemon", "stop")
# An agent may remove them too, while its daemon and host run from elsewhere.
stale = {"REGENT_THREAD_ID": read("show", "switcher")["id"], "REGENT_RUN": "dead"}
assert "expired launch" in run("uninstall", "--yes", env=stale, fail=True)
assert (versions/two).is_dir()
run("new", "remover", "--", "/bin/sh", "-c",
    f'cat >/dev/null; REGENT_INSTALL_DIR={shlex.quote(str(install))} "$REGENT_CLI" uninstall --yes --json')
removed = json.loads(run("send", "remover", "remove them", "--wait", timeout=24))
assert two in removed["removed"] and three in removed["removed"]
assert (versions/foreign/"keep").exists() and not active.exists()
assert (home/"regent.db").exists() and config.is_dir()
assert read("show", "manual")["name"] == "manual"
