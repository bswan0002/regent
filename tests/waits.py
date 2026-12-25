"""Command waits use an isolated cwd, no TTY, a durable status and their own log."""
import os
from pathlib import Path
import sys

from scratch import config, home, read, run, until


def submit(*command, actor=None, cwd=None, timeout="20s"):
    item = read("run", "--timeout", timeout, "--json", "--", *command, actor=actor, cwd=cwd)
    assert item["id"] and item["request"] and Path(item["log"]).parent == home / "logs"
    return item


def finished(item):
    return run("wait", item["request"], "--timeout", "10s")


def shell(text, **opts):
    return submit("/bin/sh", "-c", text, **opts)


workspace = home / "space included"
workspace.mkdir()
# A command wait is neither a child nor a wake: bot has no room and no wakes for one.
run("new", "bot", "-H", "none", "-d", str(workspace), "--wake-budget", "0")
(config / "config.toml").write_text("max_live_children=1\n")
run("new", "kid", "-H", "none", "--parent", "bot")
run("create", "-H", "none", actor="bot", fail=True)
root = run("send", "bot", "workspace", "--ask")
run("next", "bot")
w = shell("test ! -t 0 && test ! -t 1 && pwd; echo second >&2; exit 3", actor="bot")
run("settle", "bot", data="working")
result = finished(w)
assert "code(3)" in result and str(workspace) + "\nsecond" in result, result
assert Path(w["log"]).read_text() == str(workspace) + "\nsecond\n"
assert read("show", w["request"])["status"] == "code(3)"
assert "second" in run("next", "bot")
run("settle", "bot", data="reported")
assert run("wait", root) == "reported"
w = shell("printf 'ok\\n'; echo warning >&2")
assert finished(w) == "ok\nwarning" == run("log", w["request"])
w = shell("i=1; while [ $i -le 40 ]; do echo item$i; i=$((i+1)); done")
assert finished(w).splitlines() == [f"item{i}" for i in range(21, 41)]
assert len(Path(w["log"]).read_text().splitlines()) == 40
w = submit(sys.executable, "-c", "print('x'*40000,end='')")
assert finished(w) == "x" * 16384
assert len(Path(w["log"]).read_bytes()) == 40000
w = submit("exit", "7")
fail = finished(w)
assert "exit" in fail and "code(" in fail, fail
w = shell("echo first; sleep .6; echo second")
until(lambda: Path(w["log"]).exists() and "first" in Path(w["log"]).read_text())
run("daemon", "restart")
assert finished(w) == "first\nsecond"
for action in ["timeout", "cancel", "stop"]:
    if action == "stop":
        run("send", "bot", "go")
        run("next", "bot")
    w = shell("echo $$; exec sleep 30", actor="bot", timeout="1s" if action == "timeout" else "20s")
    log = Path(w["log"])
    until(lambda: log.exists() and log.read_text().strip())
    pid = int(log.read_text().strip())
    assert pid == read("show", w["id"])["pid"]
    if action == "cancel":
        # Any agent may cancel any wait, as the human may.
        run("new", "other", "-H", "none")
        run("cancel", w["request"], "--reason", "never mind", actor="other")
    if action == "stop":
        run("stop", "bot", "--reason", "stand down")
    result = finished(w)
    assert {"cancel": "never mind", "timeout": "timed out", "stop": "stand down"}[action] in result, result

    def gone():
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True

    until(gone)
    until(lambda: not read("show", w["id"])["host"])
    assert read("show", w["id"])["archived"]
