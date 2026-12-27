"""Where state and configuration live by default, and what moves them. An older Regent used the same directories."""
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile

cli = os.environ["R"]
scratch = Path(os.environ["REGENT_HOME"]).parent
assert scratch.name.startswith("regent-e2e.")
used = []


def profile(home=None, **extra):
    """An empty user. Only what the caller names decides a path."""
    home = home or Path(tempfile.mkdtemp(prefix="u", dir=scratch))
    env = {k: os.environ[k] for k in ("PATH", "SHELL", "REGENT_REX", "REGENT_DAEMON_IDLE_SECONDS")}
    env.update(HOME=str(home), **{k: str(home / v) for k, v in extra.items()})
    return home, env


def run(env, *args, fail=False, timeout=15):
    if env not in used:
        used.append(env)
    done = subprocess.run([cli, *args], cwd=env["HOME"], env=env, capture_output=True, text=True, timeout=timeout)
    assert done.returncode == int(fail), (args, done.returncode, done.stdout, done.stderr)
    return (done.stderr if fail else done.stdout).strip()


def lands(state, config, **extra):
    home, env = profile(**extra)
    (home / "site").mkdir()
    assert run(env, "project", "add", str(home / "site")) == str(home / config / "projects/site.toml"), extra
    store = home / state
    assert (store / "regent.db").is_file() and store.stat().st_mode & 0o777 == 0o700, (extra, list(home.rglob("*")))
    # An agent's own commands reach the same store and configuration.
    shown = 'echo "$REGENT_HOME $REGENT_STATE_DIR $REGENT_CONFIG_DIR"'
    run(env, "new", "sees", "--", "sh", "-c", shown)
    assert run(env, "send", "sees", "hi", "--wait") == f"{store} {store} {home / config}", extra
    return home, env


try:
    lands(".local/state/regent", ".config/regent")
    lands("s/regent", "c/regent", XDG_STATE_HOME="s", XDG_CONFIG_HOME="c")
    lands("old", "c/regent", REGENT_STATE_DIR="old", XDG_STATE_HOME="s", XDG_CONFIG_HOME="c")
    lands("old", "mine", REGENT_STATE_DIR="old", REGENT_CONFIG_DIR="mine", XDG_CONFIG_HOME="c")
    # REGENT_HOME moves both, so a scratch home never reads the user's configuration.
    lands("own", "own/config", REGENT_HOME="own", REGENT_STATE_DIR="old", XDG_STATE_HOME="s", XDG_CONFIG_HOME="c")
    lands("own", "mine", REGENT_HOME="own", REGENT_CONFIG_DIR="mine")
    home, env = profile()
    for name in ("REGENT_HOME", "REGENT_STATE_DIR", "XDG_STATE_HOME"):
        assert name in run(dict(env, **{name: "here"}), "list", fail=True)
    assert not (home / "here").exists()

    # The files of an older Regent stay as they are, and its Threads are not read.
    # A short path, as its socket needs.
    short = tempfile.TemporaryDirectory(prefix="regent-paths-", dir="/tmp")
    home, env = profile(Path(short.name).resolve())
    store = home / ".local/state/regent"
    store.mkdir(parents=True, mode=0o700)
    theirs = {"regent.sqlite": b"theirs", "daemon.lock": b"", "daemon.log": b"log\n", "daemon.json": b"{}"}
    for name, data in theirs.items():
        (store / name).write_bytes(data)
    assert json.loads(run(env, "list", "--all", "--json")) == []
    assert {name: (store / name).read_bytes() for name in theirs} == theirs
    run(env, "daemon", "stop")

    # While its daemon runs, ours does not start, and the command says what to do. This is how that daemon
    # holds its lock, which on Linux would not stop ours.
    with socket.socket(socket.AF_UNIX) as server:
        lock = sqlite3.connect(store / "daemon.lock", isolation_level=None)
        lock.execute("BEGIN EXCLUSIVE")
        server.bind(str(store / "daemon.sock"))
        server.listen()
        for words in (["list"], ["daemon", "restart"], ["daemon", "stop"]):
            said = run(env, *words, fail=True)
            assert "older Regent" in said and str(store) in said and "daemon stop" in said, said
        assert not (store / "api.sock").exists()
        lock.close()
    # A socket that it left behind stops nobody.
    assert run(env, "list", "--all", "--json") == "[]"
    # On Linux an older daemon can start beside ours. A restart then leaves ours up, and a stop still works.
    (store / "daemon.sock").unlink()
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(store / "daemon.sock"))
        server.listen()
        pid = json.loads(run(env, "daemon", "status", "--json"))["pid"]
        assert "older Regent" in run(env, "daemon", "restart", fail=True)
        assert json.loads(run(env, "daemon", "status", "--json"))["pid"] == pid
        run(env, "daemon", "stop")
finally:
    for env in used:
        subprocess.run([cli, "daemon", "stop"], cwd=env["HOME"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
