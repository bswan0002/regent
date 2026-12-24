"""An approval whose process dies expires, and only a person sets its turn going again."""
import json
import os
from pathlib import Path
import signal
import sys
import time

# The daemon that the first command starts passes this on to its hosts.
os.environ["REGENT_CLAUDE_SDK"] = str(Path(__file__).with_name("expiry.mjs"))
from scratch import home, read, run, until


def items(kind):
    return [i for i in read("_inbox")["items"] if i["kind"] == kind]


def prompts():
    path = home / "prompts"
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def blocked(text="need approval"):
    mid = run("send", "bot", "--ask", text)
    call, = until(lambda: read("_inbox")["approvals"])
    return mid, call["id"]


def crash():
    # This scratch daemon started that host and recorded its pid.
    os.kill(read("show", "bot")["host"], signal.SIGKILL)


def stays_put(mid, count):
    end = time.monotonic() + 2
    while time.monotonic() < end:
        assert len(prompts()) == count, prompts()[count:]
        time.sleep(.2)
    assert read("show", mid)["state"] == "Queued"
    item, = items("approval-expired")
    assert "Bash" in item["summary"] and "pwd" in item["summary"], item


def killed():
    mid, call = blocked()
    run("daemon", "restart")
    assert read("_inbox")["approvals"][0]["id"] == call
    crash()
    until(lambda: items("approval-expired"), 15)
    assert not read("_inbox")["approvals"] and not items("approval")
    assert "not pending" in run("approve", call, fail=True)
    stays_put(mid, 1)
    run("daemon", "restart")
    run("budget", "bot", "--reset")
    stays_put(mid, 1)
    run("new", "other", "-H", "none")
    run("send", "bot", "from an agent", actor="other")
    until(lambda: len(prompts()) == 2)
    stays_put(mid, 2)
    run("send", "bot", "use another path")
    until(lambda: len(prompts()) == 4)
    assert "use another path" in prompts()[2] and f"[regent {mid} from human]" in prompts()[3]
    assert not items("approval-expired")
    call, = until(lambda: read("_inbox")["approvals"])
    run("approve", call["id"])
    assert run("wait", mid, "--timeout", "5") == "allow"


def stopped():
    mid, _ = blocked()
    run("daemon", "stop")
    until(lambda: items("approval-expired"))
    stays_put(mid, 1)


def alone():
    mid, call = blocked("alone")
    assert read("show", mid)["state"] == "Waiting"
    run("approve", call)
    assert run("wait", mid, "--timeout", "5") == "alone allow"
    mid, call = blocked("alone again")
    crash()
    until(lambda: items("approval-expired"), 15)
    assert len(prompts()) == 2 and read("show", mid)["state"] == "Waiting"


def busy():
    mid, old = blocked()
    host = read("show", "bot")["host"]
    # A paused host cannot take the answer, so nothing was allowed, not even for the session.
    os.kill(host, signal.SIGSTOP)
    run("approve", old, "--session")
    os.kill(host, signal.SIGKILL)
    until(lambda: items("approval-expired"), 15)
    run("new", "other", "-H", "none")
    run("send", "bot", "slow", actor="other")
    until(lambda: len(prompts()) == 2)
    run("send", "bot", "use another path")
    run("send", "bot", "and tell me why")
    assert not items("approval-expired")
    time.sleep(.5)
    assert len(prompts()) == 2 and read("show", "bot")["turn"]
    (home / "release").touch()
    call, = until(lambda: read("_inbox")["approvals"])
    assert len(prompts()) == 4, prompts()
    assert "use another path" in prompts()[2] and "and tell me why" in prompts()[2]
    # The double asks before its host reports the prompt as read, so a pause in between leaves that unknown.
    assert f"[regent {mid} from human]" in prompts()[3]
    # The same call with the same harness id asks again, and the earlier answer cannot reach it.
    assert call["id"] != old and call["key"] == "tool"
    assert "not pending" in run("approve", old, fail=True)
    time.sleep(.5)
    assert read("_inbox")["approvals"][0]["id"] == call["id"] and read("show", mid)["state"] == "Running"
    run("deny", call["id"])
    assert run("wait", mid, "--timeout", "5") == "deny"


run("new", "bot")
{"killed": killed, "stopped": stopped, "alone": alone, "busy": busy}[sys.argv[1]]()
