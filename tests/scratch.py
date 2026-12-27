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


def recorded(thread, count):
    """Waits until exactly this many tool calls are in the last 100 rows of the Thread's history.
    That is later than the harness makes them."""
    until(lambda: sum(e["event"] == "tool" for e in read("history", thread, "--limit", "100")["rows"]) == count)


@contextlib.contextmanager
def relay(answer):
    """A REGENT_HOME whose calls go through `answer(call, forward)`, one at a time.
    `forward()` has this store's daemon do the call, and returns its reply. What `answer` returns goes
    to the client: that reply, a changed one or another, or None to lose it. So what `answer` does first
    lands after the client's last look and ahead of its call. An error in `answer` fails the test on the way out."""
    locator, done, errors = home / "endpoint", threading.Event(), []
    endpoint = locator.read_text() if locator.exists() else str(home / "api.sock")

    def serve(client):
        request = client.makefile("rb").readline()
        if not request.endswith(b"\n"):
            return  # The client went away before it had asked.

        def forward():
            with socket.socket(socket.AF_UNIX) as daemon:
                daemon.connect(endpoint)
                daemon.sendall(request)
                return json.loads(daemon.makefile("rb").readline())

        try:
            reply = answer(json.loads(request), forward)
            data = json.dumps(reply).encode() + b"\n"
        except Exception as error:
            errors.append(error)
            return
        if reply is not None:
            client.sendall(data)

    def listen(listener):
        while not done.is_set():
            try:
                client, _ = listener.accept()
            except socket.timeout:
                continue
            # A client may be gone before its answer.
            with client, contextlib.suppress(BrokenPipeError, ConnectionResetError):
                serve(client)

    # Short, as a socket's path has a limit.
    with tempfile.TemporaryDirectory(prefix="rgt-relay-", dir="/tmp") as name, socket.socket(socket.AF_UNIX) as listener:
        listener.bind(name + "/api.sock")
        listener.listen()
        listener.settimeout(.1)
        worker = threading.Thread(target=listen, args=(listener,), daemon=True)
        worker.start()
        try:
            yield name
        finally:
            done.set()
            worker.join(timeout=10)
            if errors:
                raise errors[0]
            assert not worker.is_alive(), "the relay still answers a call"


def still(now):
    """For `relay`: the daemon as a photograph, at the moment `now` and in a home that is always the same,
    so that two looks at one screen show the same frame. The client may only look. What it has seen is not stored."""
    def answer(call, forward):
        word = call["words"][0]
        if word in ("seen", "read"):
            return {}
        assert word in ("_fleet", "_native", "history", "show"), f"a still client may only look, and it tried to {word}"
        reply = forward()
        if word == "_native":
            return reply  # The client opens the transcript that this names. The other paths it only shows.
        if word == "_fleet" and not reply.get("code"):
            reply["output"] = json.dumps(dict(json.loads(reply["output"]), now=now))
        return json.loads(json.dumps(reply).replace(str(home), "/Users/you/Dev"))
    return answer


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
