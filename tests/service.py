"""Exercise the wire protocol and daemon ownership entirely under an e2e store."""
import concurrent.futures
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import time

from scratch import cli, config, home, read, run, until


def endpoint(root=home):
    locator = root / "endpoint"
    return Path(locator.read_text()) if locator.exists() else root / "api.sock"


def wire(words, *, drop=False, **extra):
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(6)
        stream.connect(str(endpoint()))
        frame = dict(words=words, cwd=str(home), pid=os.getpid())
        frame.update(extra)
        stream.sendall(json.dumps(frame).encode() + b"\n")
        if not drop:
            return json.loads(stream.makefile("rb").readline())


def service():
    def start(_):
        return read("daemon", "status")
    with concurrent.futures.ThreadPoolExecutor(12) as pool:
        runs = list(pool.map(start, range(24)))
    assert all(item["pid"] == runs[0]["pid"] for item in runs)
    assert runs[0]["storage"] == 1 and runs[0]["build"]
    assert "protocol" in wire(["list"], protocol=99)["error"]
    assert "database" in wire(["daemon", "restart"], input=json.dumps(
        dict(build="2.0.1", storage=55, downgrade=True)))["error"]
    assert start(None)["pid"] == runs[0]["pid"]
    run("_daemon")  # A second writer loses the lock and exits.
    assert start(None)["pid"] == runs[0]["pid"]
    for _ in range(64):
        wire(["daemon", "status"], drop=True)
    assert start(None)["pid"] == runs[0]["pid"]
    words = ["new", "manual", "-H", "none"]
    wire(words, drop=True, id="create")
    assert not wire(words, id="create")["code"]
    mid = wire(["send", "manual", "one", "--ask"], id="repeat")["output"]
    run("daemon", "restart")
    assert wire(["send", "manual", "one", "--ask"], id="repeat")["output"] == mid
    for changed in (dict(cwd=str(config)), dict(message="other"), dict(origin="block:a"), dict(input="other")):
        assert "different arguments" in wire(["send", "manual", "one", "--ask"], id="repeat", **changed)["error"]
    assert "different arguments" in wire(["send", "manual", "two", "--ask"], id="repeat")["error"]
    assert "one" in run("next", "manual")
    run("settle", "manual", data="done")
    assert not run("next", "manual")
    assert run("wait", mid, "--timeout", "1s") == "done"
    words = ["send", "manual", "--", "read @a @plain"]
    picks = [dict(kind="file", target="a", start=5, end=7)]
    assert wire(words, mentions=[dict(picks[0], start=6)])["code"]
    assert wire(words, actor="manual", mentions=picks)["code"]
    selected = wire(words, id="selected", mentions=picks)
    assert not selected["code"], selected
    run("daemon", "restart")
    assert wire(words, id="selected", mentions=picks)["output"] == selected["output"]
    assert "different arguments" in wire(words, id="selected")["error"]
    assert read("show",selected["output"])["body"] == words[-1]
    assert "read `a` @plain" in run("next","manual","--prompt")
    run("settle","manual",data="done")
    assert not run("next","manual")
    error = run("daemon", "stop", env={"REGENT_HOOK_CREDENTIAL": "broken"}, fail=True)
    assert "hook" in error or "credential" in error, error
    assert "no live thread" in run("daemon", "stop", actor="absent", fail=True)
    assert "stopped" in run("daemon", "stop", actor="manual")
    run("daemon", "stop")
    with sqlite3.connect(home / "regent.db") as db:
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert db.execute("PRAGMA user_version").fetchone() == (1,)
        assert db.execute("select count(*) from state where k='m/m1'").fetchone() == (1,)
    db.close()


def long_path():
    root = home / ("long socket path " * 8)
    env = {"REGENT_HOME": str(root)}
    run("new", "warm", env=env)
    try:
        assert len(str(root).encode()) > 104
        path = endpoint(root)
        assert path.is_socket() and str(path).startswith("/tmp/regent-") and len(str(path)) < 80
        assert (path.parent.stat().st_mode & 0o077) == 0
        assert "accepted" in run("send", "warm", "accepted", "--wait", env=env)
        before = read("show", "warm", env=env)
        report = read("daemon", "restart", env=env)
        assert report["previous"]["hosts"] == [before["id"]]
        assert report["current"]["pid"] != report["previous"]["pid"]
        assert "again" in run("send", "warm", "again", "--wait", env=env)
        assert before["host"] == read("show", "warm", env=env)["host"]
        assert before["session"] == read("show", "warm", env=env)["session"]
    finally:
        run("daemon", "stop", env=env)
    assert not path.exists() and not path.parent.exists()
    victim = root / "ordinary"
    victim.write_text("keep")
    (root / "endpoint").write_text(str(victim))
    assert run("daemon", "status", env=env, fail=True)
    assert victim.read_text() == "keep"


def versions():
    exe = home / "test-cli"
    shutil.copy2(cli, exe)
    stamp = home / "test-cli.version"
    def daemon(*words):
        return subprocess.run([exe, "daemon", *words, "--json"], cwd=home, capture_output=True, text=True, timeout=8)
    stamp.write_text("2.0.0\n")
    status = json.loads(daemon("status").stdout)
    assert status["build"] == "2.0.0"
    stamp.write_text("1.9.0\n")
    old = daemon("restart")
    assert old.returncode and "downgrade" in old.stdout
    assert read("daemon", "status")["pid"] == status["pid"]
    result = json.loads(daemon("restart", "--downgrade").stdout)
    assert result["current"]["build"] == "1.9.0" and result["previous"]["build"] == "2.0.0"
    stamp.write_text("2.1.0")
    assert json.loads(daemon("restart").stdout)["current"]["build"] == "2.1.0"
    stamp.write_text("2.2.0")
    subprocess.check_call([exe, "list", "--json"], cwd=home, stdout=subprocess.DEVNULL)
    assert json.loads(daemon("status").stdout)["build"] == "2.2.0"
    run("new", "running", "--", "sh", "-c", "cat >/dev/null; sleep 6")
    run("send", "running", "hold")
    until(lambda: read("show", "running")["host"])
    stamp.write_text("2.3.0")
    busy = subprocess.run([exe, "list", "--json"], cwd=home, text=True, capture_output=True, timeout=3)
    assert "busy" in busy.stderr and len(json.loads(busy.stdout)) == 1
    assert json.loads(daemon("status").stdout)["build"] == "2.2.0"
    run("stop", "running")
    assert json.loads(daemon("stop").stdout)["stopped"]
    with sqlite3.connect(home / "regent.db") as db:
        db.execute("PRAGMA user_version=101")
    db.close()
    assert "schema 101" in run("daemon", "restart", "--downgrade", fail=True)
    with sqlite3.connect(home / "regent.db") as db:
        assert db.execute("PRAGMA user_version").fetchone() == (101,)
    db.close()


def emergency():
    run("daemon", "status")
    # Unlink only the endpoint created by this test. A stop should reach its own
    # generation even without the socket. No client reads a pid to send a signal.
    target = endpoint()
    assert target.is_socket()
    target.unlink()
    summary = read("daemon", "stop")
    assert summary["forced"] and "missing" in summary["reason"]
    target.write_text("private file")
    assert "non-socket" in run("daemon", "status", fail=True)
    assert target.read_text() == "private file"
    target.unlink()
    s = read("daemon", "status", env={"REGENT_DAEMON_IDLE_SECONDS": "1"})
    until(lambda: not endpoint().exists(), seconds=5)
    assert read("daemon", "status")["pid"] != s["pid"]
    # A client that calls while a daemon closes outlasts it.
    run("daemon", "stop")
    with (home / "daemon.lock").open() as closing:
        fcntl.flock(closing, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            client = pool.submit(read, "daemon", "status")
            time.sleep(.6)
            assert not client.done()
            fcntl.flock(closing, fcntl.LOCK_UN)
            assert client.result()["pid"] != s["pid"]


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def removed():
    """Open mail and running work keep a daemon, but not once its store is gone."""
    root = home / "gone"
    env = {"REGENT_HOME": str(root)}
    run("new", "manual", "-H", "none", env=env)
    run("send", "manual", "--ask", "never answered", env=env)
    note = home / "work-pid"
    run("new", "worker", "--", "/bin/sh", "-c", f"cat >/dev/null; echo $$ > '{note}'; exec sleep 40", env=env)
    run("send", "worker", "hold", env=env)
    until(lambda: note.exists() and note.read_text().strip())
    work = int(note.read_text())
    daemon = read("daemon", "status", env=env)["pid"]
    assert alive(daemon) and alive(work)
    shutil.rmtree(root)
    until(lambda: not alive(daemon), seconds=6)
    until(lambda: not alive(work), seconds=6)
    assert not root.exists()
    # The hosts of a daemon that died do not wait for one in a store that was half deleted.
    note.unlink()
    run("new", "worker", "--", "/bin/sh", "-c", f"cat >/dev/null; echo $$ > '{note}'; exec sleep 40", env=env)
    run("send", "worker", "hold", env=env)
    run("new", "bot", env=env)
    run("send", "bot", "warm", "--wait", env=env)
    until(lambda: note.exists() and note.read_text().strip())
    pids = [int(note.read_text())] + [until(lambda: read("show", who, env=env)["host"]) for who in ("worker", "bot")]
    os.kill(read("daemon", "status", env=env)["pid"], signal.SIGKILL)
    time.sleep(.5)
    assert all(map(alive, pids)), pids
    shutil.rmtree(root)
    root.mkdir(mode=0o700)
    until(lambda: not any(map(alive, pids)), seconds=8)
    assert not list(root.iterdir())


def replaced():
    """A daemon that outlives its store leaves the files of the one that took its place alone."""
    for name in ("swapped", "swapped under a long path " * 5):
        root, aside = home / name.strip(), home / "aside"
        env = {"REGENT_HOME": str(root), "REGENT_DAEMON_IDLE_SECONDS": "1"}
        run("new", "before", "-H", "none", env=env)
        old, before = read("daemon", "status", env=env)["pid"], endpoint(root)
        # Hold this test's own daemon still, so that its cleanup always follows the replacement.
        os.kill(old, signal.SIGSTOP)
        try:
            root.rename(aside)
            env["REGENT_DAEMON_IDLE_SECONDS"] = "600"
            run("new", "after", "-H", "none", env=env)
            new = read("daemon", "status", env=env)["pid"]
            files = {path: path.read_text() for path in (root / "generation", root / "live-build")}
            assert new != old
        finally:
            os.kill(old, signal.SIGCONT)
        until(lambda: not alive(old), seconds=6)
        assert all(path.exists() and path.read_text() == text for path, text in files.items()), files
        assert endpoint(root).is_socket() and not (root / "daemon.error").exists()
        assert before == endpoint(root) or not before.parent.exists()
        assert read("daemon", "status", env=env)["pid"] == new
        assert [a["name"] for a in read("list", "--all", env=env)] == ["after"]
        run("daemon", "stop", env=env)
        assert not (root / "generation").exists() and not (root / "live-build").exists()
        env["REGENT_HOME"] = str(aside)
        assert [a["name"] for a in read("list", "--all", env=env)] == ["before"]
        run("daemon", "stop", env=env)
        shutil.rmtree(aside)


globals()[sys.argv[1]]()
