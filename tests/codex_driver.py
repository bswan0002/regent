"""The Codex driver against a scripted app-server: races and requests that a real one rarely makes."""
import itertools
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from scratch import cli, home, read, run, until

codex = Path(os.environ["CODEX_HOME"])
assert codex.parent == home
codex.mkdir(exist_ok=True)
login = Path(os.environ["HOME"]) / "login"
login.mkdir()
double = login / "codex"
double.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(__file__).with_name("codex_server.py")}" "$@"\n')
double.chmod(0o700)
turns = itertools.count(1)


def heard(method=None):
    log = codex / "heard"
    rows = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return [m for m in rows if method is None or m.get("method") == method]


def tell(**order):
    with open(codex / "say", "a") as script:
        script.write(json.dumps(order) + "\n")


def event(method, id=None, thread="t1", **params):
    message = dict(method=method, params=dict(threadId=thread, **params))
    if id is not None:
        message["id"] = id
    tell(send=message)


def pilot():
    return read("show", "pilot")


def state(mid):
    return read("show", mid)["state"]


def said(id):
    return until(lambda: next((m.get("result") for m in heard() if m.get("id") == id and "method" not in m), None))


def rows(kind):
    return [e for e in read("history", "pilot", "--limit", "128")["rows"] if e["event"] == kind]


def read_by(turn, client):
    event("item/started", turnId=turn, item=dict(type="userMessage", id=f"in-{client}", clientId=client, content=[]))


def begin(client):
    """Codex starts a turn and reads a prompt with this client's id."""
    turn = f"turn-{next(turns)}"
    event("turn/started", turn=dict(id=turn))
    if client is not None:
        read_by(turn, client)
    return turn


def end(turn, text="", status="completed", **more):
    if text:
        event("item/completed", turnId=turn, item=dict(type="agentMessage", id=f"a-{turn}", text=text))
    event("turn/completed", turn=dict(id=turn, status=status, **more))


def sent(method, count=1):
    """The newest of `count` requests, once Codex has them."""
    return until(lambda: (heard(method)[count - 1:] or [None])[0])["params"]


def ask(text, *args):
    return run("send", "pilot", "--ask", *args, text)


run("new", "pilot", "-H", "codex", "--permission-mode", "manual")

first = ask("one")
prompt = sent("turn/start")
turn = begin(prompt["clientUserMessageId"])
host = until(lambda: pilot()["begun"] and pilot())["host"]

# A steer that the turn never read is delivered again, after the turn's own answer.
run("send", "pilot", "--mode", "steer", "look here")
steer = sent("turn/steer")
assert steer["expectedTurnId"] == turn and "look here" in steer["input"][0]["text"]
end(turn, "first answer")
assert run("wait", first, "--timeout", "9") == "first answer"
again = sent("turn/start", 2)
assert "look here" in again["input"][0]["text"]
assert rows("dropped")
end(begin(again["clientUserMessageId"]), "seen")
until(lambda: not pilot()["turn"])

# So is one that Codex refuses because the turn has just ended.
tell(answer="turn/steer", error=dict(code=-32600, message="no active turn to steer"))
second = ask("two")
turn = begin(sent("turn/start", 3)["clientUserMessageId"])
until(lambda: pilot()["begun"])
run("send", "pilot", "--mode", "steer", "too late")
sent("turn/steer", 2)
end(turn, "second answer")
assert run("wait", second, "--timeout", "9") == "second answer"
late = sent("turn/start", 4)
assert "too late" in late["input"][0]["text"]
end(begin(late["clientUserMessageId"]), "done")
until(lambda: not pilot()["turn"])

# Regent can send in the moment before a turn says that it is the user's. An
# interrupt takes that prompt back from Codex's queue, and leaves their turn alone.
typed = begin(None)
time.sleep(.3)
queued = ask("three")
sent("thread/queue/add")
read_by(typed, "tui-1")
until(lambda: pilot()["busy"] and pilot()["user_at"])
run("cancel", queued)
assert sent("thread/queue/delete")["queuedSubmissionId"] == "q1"
until(lambda: not pilot()["turn"])
assert not heard("turn/interrupt")
end(typed, "for the user")
until(lambda: not pilot()["busy"])

# What the user queued first is theirs, though Regent waits too.
typed = begin(None)
time.sleep(.3)
queued = ask("four")
row = sent("thread/queue/add", 2)
read_by(typed, "tui-2")
end(typed, "one of theirs")
typed = begin("tui-3")
end(typed, "another of theirs")
end(begin(row["clientUserMessageId"]), "fourth answer")
assert run("wait", queued, "--timeout", "9") == "fourth answer"

# A prompt can join a turn that the user started just before it.
typed = begin(None)
time.sleep(.3)
queued = ask("four and a half")
row = sent("thread/queue/add", 3)
read_by(typed, "tui-4")
read_by(typed, row["clientUserMessageId"])
end(typed, "both answered")
assert run("wait", queued, "--timeout", "9") == "both answered"

# Codex can start a turn by itself. Nobody has spoken.
before = pilot()["user_at"]
turn = begin(None)
event("item/started", turnId=turn, item=dict(type="reasoning", id="r"))
until(lambda: pilot()["busy"])
assert pilot()["user_at"] == before and pilot()["turn_origin"] == "harness"
end(turn, "by itself")
until(lambda: not pilot()["busy"])

# Approvals say what is wanted. One from a subagent waits for the same person.
fifth = ask("five")
turn = begin(sent("turn/start", 5)["clientUserMessageId"])
event("item/started", turnId=turn, item=dict(type="fileChange", id="f1", status="inProgress", changes=[dict(path="/w/a.txt", kind=dict(type="add"), diff="")]))
event("item/fileChange/requestApproval", id=901, turnId=turn, itemId="f1", reason="outside the workspace")
event("item/commandExecution/requestApproval", id="sub", thread="t2", turnId="other", itemId="c1", command="make", cwd="/w")
until(lambda: len(pilot()["approvals"]) == 2)
change, command = pilot()["approvals"]
assert change["tool"] == "fileChange" and json.loads(change["detail"]) == dict(files=["/w/a.txt"], reason="outside the workspace")
assert command["tool"] == "command" and json.loads(command["detail"]) == dict(command="make", cwd="/w")
run("approve", change["id"], "--session")
run("deny", command["id"])
assert said(901) == dict(decision="acceptForSession") and said("sub") == dict(decision="decline")
event("item/permissions/requestApproval", id=902, turnId=turn, itemId="p", permissions=dict(network=None, fileSystem=dict(write=["/x"])))
until(lambda: pilot()["approvals"])
run("approve", pilot()["approvals"][0]["id"])
assert said(902) == dict(permissions=dict(fileSystem=dict(write=["/x"])), scope="turn")
event("item/commandExecution/requestApproval", id=903, turnId=turn, itemId="c2", command="ls", cwd="/w")
until(lambda: pilot()["approvals"])
event("serverRequest/resolved", requestId=903)
until(lambda: not pilot()["approvals"])

# Dialogs end at once when nobody can see them, and a human reads about them.
event("item/tool/requestUserInput", id=904, turnId=turn, itemId="d", questions=[dict(id="q", question="Which one?")])
assert "q" in said(904)["answers"]
event("mcpServer/elicitation/request", id=905, turnId=turn, serverName="db", message="Your name?", mode="form")
assert said(905)["action"] == "cancel"
event("item/tool/call", id=906, turnId=turn)
until(lambda: any(m.get("id") == 906 and m["error"]["code"] == -32601 for m in heard() if "error" in m))

# With a TUI they are the user's. Closing it brings back what they left.
viewer = subprocess.Popen([cli, "attach", "pilot", "--here"], cwd=home, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    until(lambda: (codex / "tui").exists() and pilot()["attached"])
    time.sleep(.4)
    event("item/commandExecution/requestApproval", id=907, turnId=turn, itemId="c3", command="rm x", cwd="/w")
    event("item/tool/requestUserInput", id=908, turnId=turn, itemId="d", questions=[dict(id="q", question="Now?")])
    time.sleep(.6)
    assert not pilot()["approvals"] and not any(m.get("id") in (907, 908) for m in heard())
finally:
    (codex / "tui").unlink(missing_ok=True)
    viewer.wait(timeout=15)
until(lambda: pilot()["approvals"])
assert "rm x" in pilot()["approvals"][0]["detail"] and "q" in said(908)["answers"]
run("approve", pilot()["approvals"][0]["id"])
assert said(907) == dict(decision="accept")

# A failed turn keeps the error that Codex gave up on.
event("error", turnId=turn, willRetry=True, error=dict(message="again", codexErrorInfo=None))
event("error", turnId=turn, willRetry=False, error=dict(message="the model is gone", codexErrorInfo="badRequest"))
end(turn, status="failed", error=None)
until(lambda: state(fifth) == "Failed")
assert "the model is gone" in read("show", fifth)["reply"]

# A background terminal keeps an idle Thread's app-server, until it ends.
sixth = ask("six")
tell(answer="thread/backgroundTerminals/list", data=[dict(processId="1", itemId="i", command="serve", cwd="/w")])
end(begin(sent("turn/start", 6)["clientUserMessageId"]), "sixth answer")
assert run("wait", sixth, "--timeout", "9") == "sixth answer"
until(lambda: pilot()["background"])
tell(answer="thread/backgroundTerminals/list", data=[])
until(lambda: not pilot()["background"], seconds=9)

# An interrupt that arrives after the turn's end is no failure of the server.
tell(answer="turn/interrupt", error=dict(code=-32600, message="no active turn to interrupt"))
seventh = ask("seven")
turn = begin(sent("turn/start", 7)["clientUserMessageId"])
until(lambda: pilot()["begun"])
run("cancel", seventh)
sent("turn/interrupt")
end(turn, "finished anyway")
until(lambda: not pilot()["turn"])
assert pilot()["host"] == host and state(seventh) == "Cancelled"

# A prompt that Codex refuses is tried again, and fails when it never works. The server lives on.
tell(answer="turn/start", error=dict(code=-32600, message="refused by the fixture"))
time.sleep(.2)
eighth = ask("eight")
until(lambda: state(eighth) == "Failed")
assert any("refused by the fixture" in e["text"] for e in rows("activity"))
assert pilot()["host"] == host
