"""Use from e2e.sh, which supplies an empty private store for each scenario."""
import contextlib
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import tempfile
import threading
import time

home = Path(os.environ["REGENT_HOME"])
config = Path(os.environ["REGENT_CONFIG_DIR"])
cli = Path(os.environ["R"])
assert config == home / "config" and home.parent.name.startswith("regent-e2e.")
os.environ.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")


def run(*args, cwd=None, actor=None, data=None, fail=False, timeout=15, env=None):
    """Every failure exits 1. Pass fail=2 where Regent leaves a TUI, a Thread or a wait as it is."""
    variables = dict(os.environ, **(env or {}))
    if actor:
        variables["REGENT_AGENT"] = actor
    result = subprocess.run([cli, *args], cwd=cwd or home, env=variables, input=data,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout)
    assert result.returncode == int(fail), (args, result.returncode, result.stderr, result.stdout[:300])
    return (result.stderr or result.stdout).strip() if fail else result.stdout.strip()


def read(*args, **opts):
    return json.loads(run(*args, "--json", **opts))


def until(fn, seconds=8):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = fn()
        if value:
            return value
        time.sleep(.08)
    raise AssertionError(f"condition did not hold within {seconds}s")


@contextlib.contextmanager
def relay(before):
    """A REGENT_HOME whose calls reach this store's daemon once `before` has seen their words.
    What `before` does lands after the caller's last look and ahead of its call."""
    locator, done = home / "endpoint", threading.Event()
    endpoint = locator.read_text() if locator.exists() else str(home / "api.sock")

    def forward(listener):
        while not done.is_set():
            try:
                client, _ = listener.accept()
            except socket.timeout:
                continue
            with client:
                request = client.makefile("rb").readline()
                if not request:
                    continue
                before(json.loads(request)["words"])
                with socket.socket(socket.AF_UNIX) as daemon:
                    daemon.connect(endpoint)
                    daemon.sendall(request)
                    reply = daemon.makefile("rb").readline()
                with contextlib.suppress(BrokenPipeError):
                    client.sendall(reply)

    # Short, as a socket's path has a limit.
    with tempfile.TemporaryDirectory(prefix="rgt-relay-", dir="/tmp") as name, socket.socket(socket.AF_UNIX) as listener:
        listener.bind(name + "/api.sock")
        listener.listen()
        listener.settimeout(.1)
        worker = threading.Thread(target=forward, args=(listener,), daemon=True)
        worker.start()
        try:
            yield name
        finally:
            done.set()
            worker.join(timeout=2)


def gone(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True


def git(cwd, *args, fail=False):
    assert home in cwd.resolve().parents or cwd.resolve() == home
    result = subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid",
                             "-c", "commit.gpgsign=false", *args], cwd=cwd, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
    assert bool(result.returncode) == fail, (args, result.returncode, result.stderr)
    return result.stdout.strip()


def repo(path):
    path.mkdir(parents=True, exist_ok=True)
    git(path, "init", "-b", "main")
    (path / "sample").write_text("first\n")
    git(path, "add", "sample")
    git(path, "commit", "-m", "fixture")
    return path


def package_script():
    """Stands for scripts/package.sh: this program and what an upgrade checks for, without a compiler."""
    root = Path(__file__).resolve().parents[1]
    return f"""set -eu
test -z "${{REGENT_THREAD_ID:-}}${{REGENT_RUN:-}}${{REGENT_AGENT:-}}"
root={shlex.quote(str(root))}
mkdir -p "$1/adapters" "$1/.claude-plugin" "$1/plugins"
cp {shlex.quote(str(cli))} "$1/regent"
echo "$REGENT_BUILD_VERSION" > "$1/regent.version"
cp "$root"/adapters/claude.mjs "$root"/adapters/pi.ts "$1/adapters/"
cp "$root"/.claude-plugin/marketplace.json "$1/.claude-plugin/"
cp -R "$root"/plugins/regent "$1/plugins/"
"""


if not home.exists():
    home.mkdir(mode=0o700)
config.mkdir(exist_ok=True)
