"""What the scripted Codex tests share: the app-server double, what it heard, and what it says next."""
import itertools
import json
import os
from pathlib import Path
import sys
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


def told():
    """Codex has said everything so far, whether or not the host has read it."""
    until(lambda: (codex / "told").read_text() == str((codex / "say").stat().st_size))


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


def child(name, *args):
    """What the pilot's own agent creates."""
    launch = [m for m in heard() if m.get("method") in ("thread/start", "thread/resume")][-1]["params"]["config"]
    env = {key: launch["shell_environment_policy.set." + key] for key in ("REGENT_THREAD_ID", "REGENT_RUN")}
    made = read("create", "--name", name, *args, env=dict(env, CODEX_THREAD_ID="t1", CLAUDE_CODE_SESSION_ID=""))
    assert read("show", made["id"])["parent"] == pilot()["id"]
    return made["id"]


def ask(text, *args):
    return run("send", "pilot", "--ask", *args, text)
