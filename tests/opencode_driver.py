"""The OpenCode driver against a double of `opencode serve`, for orders of events a real one
gives only by chance. Each case has a Thread, and so a server, of its own.

The double follows OpenCode 2.5.1 as tests/live_opencode.py sees it: input queued behind a turn is
read inside that same execution, a turn that is cut short leaves it in the inbox, a rejection with
no message ends the turn, and skills are listed only after the plugins.
"""
from concurrent.futures import ThreadPoolExecutor
import http.server
import json
import os
from pathlib import Path
import sys
import threading
import time
import traceback
import urllib.parse

STATE = Path(os.environ["REGENT_HOME"]) / "opencode"
NAMES = ("PATH", "HOME", "REGENT_CLI", "REGENT_OPENCODE_SESSION", "OPENCODE_PASSWORD")


def wait_for(path, there=True):
    end = time.monotonic() + 20
    while path.exists() != there:
        assert time.monotonic() < end, path
        time.sleep(.02)


class Double:
    def __init__(self):
        self.lock = threading.RLock()
        self.feeds, self.inbox, self.messages, self.log = [], [], [], []
        self.sid, self.running, self.count, self.plugins_at = "", False, 0, 0
        self.answered, self.stop = threading.Event(), threading.Event()
        self.reply, self.failed, self.model = None, False, None

    def emit(self, kind, **data):
        line = b"data: " + json.dumps(dict(type=kind, data=dict(dict(sessionID=self.sid), **data))).encode() + b"\n\n"
        for feed in self.feeds:
            feed.write(line)
            feed.flush()

    def next_id(self, prefix):
        self.count += 1
        return f"{prefix}_{self.count}"

    def record(self, **entry):
        with self.lock:
            self.log.append(entry)
            whole = STATE / f"{os.environ['REGENT_THREAD_ID']}.json"
            part = whole.with_suffix(".part")
            part.write_text(json.dumps(self.log))
            part.replace(whole)  # The test never reads half a log.

    def enqueue(self, text, metadata=None, kind="user"):
        row = dict(id=self.next_id("msg"), type=kind, payload=dict(text=text, metadata=metadata or {}))
        self.inbox.append(row)
        self.emit("session.inbox.enqueued", inboxID=row["id"], item={k: row[k] for k in ("type", "payload")})
        return row

    def say(self, text):
        self.emit("session.text.ended", assistantMessageID=self.next_id("msg"), ordinal=0, text=text)

    def execute(self, end="succeeded", hold=0.0):
        """One execution: it reads all of the inbox, unless its first turn is cut short."""
        self.running = True
        self.emit("session.execution.started")
        chosen = STATE / "default"
        self.emit("session.step.started", model=self.model or dict(providerID="loop", id=chosen.read_text() if chosen.exists() else "first", variant="high"))
        while self.inbox:
            row = self.inbox.pop(0)
            self.messages.append(row)
            self.emit("session.inbox.delivered", inboxID=row["id"])
            time.sleep(hold)
            word = row["payload"]["text"].split()[-1]
            if end != "succeeded":
                break
            if not self.act(word):
                end = "interrupted"
                break
        self.running = False
        self.emit("session.execution." + end, **(dict(reason="user") if end == "interrupted" else
                  dict(error=dict(type="provider.internal", message="broken")) if end == "failed" else {}))

    def act(self, word):
        if word == "APPROVE":
            self.answered.clear()
            ask = self.next_id("per")
            self.emit("permission.asked", id=ask, action="shell", resources=["ls"], save=["ls *"])
            assert self.answered.wait(20)
            self.emit("permission.replied", requestID=ask, reply=self.reply["decision"])
            if self.reply["decision"] == "reject" and not self.reply.get("message"):
                return False
            self.say(self.reply.get("message") or self.reply["decision"])
        elif word == "LATE":
            ask = self.next_id("per")
            self.emit("permission.asked", id=ask, action="shell", resources=["ls"])
            (STATE / "asked").touch()
            wait_for(STATE / "answered")
            for _ in range(64):
                self.emit("noise", text="x" * 16384)
            self.emit("permission.replied", requestID=ask, reply="once")
            wait_for(STATE / "finish")
            self.say("once")
        elif word in ("SUBAGENT", "HOLDING"):
            # It works on after the turn, and so does its request.
            child = dict(sessionID=self.sid + "c")
            self.emit("session.created", **child, parentID=self.sid)
            ask = self.next_id("per")
            self.emit("permission.asked", **child, id=ask, action="shell", resources=["ls"])
            self.answered.clear()

            def settle():
                assert self.answered.wait(20)
                self.emit("permission.replied", **child, requestID=ask, reply=self.reply["decision"])
                self.record(subagent=self.reply["decision"])
            threading.Thread(target=settle).start()
            if word == "HOLDING":
                self.stop.clear()
                return not self.stop.wait(20)
            time.sleep(.4)
            self.say("started one")
        elif word == "DROPPED":
            self.emit("permission.asked", id=self.next_id("per"), action="shell", resources=["ls"])
            time.sleep(.6)
            return False
        elif word == "TWINS":
            # OpenCode answers every waiting request that a session approval covers.
            self.answered.clear()
            asks = [self.next_id("per") for _ in range(2)]
            for ask in asks:
                self.emit("permission.asked", id=ask, action="shell", resources=["ls"])
            assert self.answered.wait(20)
            for ask in asks:
                self.emit("permission.replied", requestID=ask, reply=self.reply["decision"])
            self.say(self.reply["decision"])
        elif word == "TOOLS":
            for call, how in (("good", "success"), ("bad", "failed")):
                self.emit("session.tool.input.started", id=call, name="shell")
                self.emit("session.tool.called", id=call, input=dict(command="ls"))
                self.emit("session.tool." + how, id=call)
            self.say("ran both")
        elif word == "FORM":
            self.answered.clear()
            self.emit("form.created", form=dict(id=self.next_id("frm"), sessionID=self.sid, title="Questions",
                      fields=[dict(key="q0", type="string", title="Pick", description="Which one?")]))
            assert self.answered.wait(20)
            self.say(self.reply)
        else:
            self.say("answer to " + word)
        return True

    def prompt(self, body):
        with self.lock:
            self.record(prompt=body)
            word = body["text"].split()[-1]
            if any(s["id"] == "refused" for s in body.get("skills", [])):
                return 400, dict(_tag="InvalidRequestError", message="Skill not found: refused")
            first = not any(m["payload"]["text"].split()[-1] == word for m in self.messages)
            how = {"OVERLAP": "succeeded", "WITHDRAWN": "succeeded", "STOPPED": "interrupted", "BROKEN": "failed"}.get(word)
            if how and first:
                # A person's turn starts just before this prompt arrives, and is still to be reported.
                self.messages.append(dict(id="seen", payload=dict(text=word)))
                self.enqueue("typed PERSON")
                threading.Thread(target=self.execute, args=(how, 3 if word == "WITHDRAWN" else .5)).start()
                while self.inbox:
                    time.sleep(.01)
                row = self.enqueue(body["text"], body["metadata"])
                return 200, dict(data=row)
            row = self.enqueue(body["text"], body["metadata"])
            if not self.running:
                self.running = True
                threading.Thread(target=self.execute).start()
            if word == "BACKGROUND":
                threading.Timer(.6, self.background).start()
            return 200, dict(data=row)

    def background(self):
        info = dict(kind="shell", id="sh_1", sessionID=self.sid)
        self.emit("experimental.job.updated", info=dict(info, status="running"))
        time.sleep(1.2)
        self.emit("experimental.job.updated", info=dict(info, status="completed"))
        self.enqueue("the background RESULT", kind="synthetic")
        self.execute()

    def request(self, method, path, body):
        route, _, query = path.partition("?")
        if route.startswith("/api/session/"):
            self.sid = self.sid or route.split("/")[3]  # A new server of a session that exists.
        if route.endswith("/prompt"):
            return self.prompt(body)
        if route == "/api/session":
            self.sid, self.model = body["id"], body.get("model")
        elif route.endswith("/model"):
            self.model = body["model"]
            self.record(model=body["model"])
        elif route.endswith("/environment"):
            given = body["variables"]  # The developer's own. Only what this test names goes to the store.
            self.record(names=[k for k in NAMES if k in given], environment={k: given.get(k) for k in ("REGENT_THREAD_ID", "OPENCODE_CONFIG_CONTENT")})
        elif route in ("/api/plugin", "/api/skill"):
            self.plugins_at = self.plugins_at or time.monotonic() + .7
            ready = time.monotonic() > self.plugins_at
            own = [dict(id="report")]
            ours = [dict(id=name) for name in ("tdd", "review", "refused")]
            return 200, dict(data=([dict(id="skill")] if ready else []) if route == "/api/plugin" else own + (ours if ready else []))
        elif "/permission/" in route:
            word = self.messages[-1]["payload"]["text"]
            if "UNSURE" in word and not self.failed:
                self.failed = True
                return 500, dict(_tag="UnknownError")
            self.reply = body
            self.answered.set()
            if "GONE" in word:
                return 404, dict(_tag="PermissionNotFoundError")
        elif "/form/" in route:
            self.reply = urllib.parse.parse_qs(query)["message"][0]
            self.answered.set()
        elif "/inbox/" in route:
            row = route.rsplit("/", 1)[1]
            if not any(r["id"] == row for r in self.inbox):
                return 404, dict(_tag="NotFound")
            self.inbox = [r for r in self.inbox if r["id"] != row]
            self.emit("session.inbox.cancelled", inboxID=row)
        elif route.endswith("/interrupt"):
            self.record(interrupt=True)
            self.stop.set()
        elif route.endswith("/inbox"):
            return 200, dict(data=self.inbox)
        elif route.endswith("/message"):
            return 200, dict(data=[dict(id=m["id"], metadata=m["payload"].get("metadata", {})) for m in self.messages])
        return 200, dict(data=dict(id=self.sid))


def serve():
    double = Double()

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def go(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            if self.path == "/api/event":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                double.feeds.append(self.wfile)
                threading.Event().wait()
            status, reply = double.request(self.command, self.path, body)
            data = json.dumps(reply).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = go

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    print(f"listening on http://127.0.0.1:{server.server_port}", flush=True)
    server.serve_forever()


if sys.argv[1:2] == ["serve"]:
    serve()
    sys.exit()
if sys.argv[1:2] == ["--server"]:
    # The TUI. It closes when the test removes this file.
    (STATE / "tui").touch()
    wait_for(STATE / "tui", there=False)
    sys.exit()

import signal  # noqa: E402
import socket  # noqa: E402
import subprocess  # noqa: E402

from scratch import cli, home, read, run, until  # noqa: E402


class Bot:
    def __init__(self, name):
        self.name = name
        run("new", name, "-H", "opencode", "--permission-mode", "manual")

    def show(self):
        return json.loads(run("show", self.name))

    def ask(self, text):
        return run("send", self.name, text, "--ask")

    def answer(self, mid):
        return run("wait", mid, "--timeout", "20", timeout=25)

    def log(self, key):
        return [e[key] for e in json.loads((STATE / f"{self.show()['id']}.json").read_text()) if key in e]

    def approval(self):
        return until(lambda: self.show()["approvals"], 15)[0]


def overlap(b):
    """A delivery that joins a person's turn: each keeps its own history entry and text."""
    mid = b.ask("OVERLAP")
    assert b.answer(mid) == "answer to OVERLAP"
    ended = [r for r in read("history", b.name)["rows"] if r["event"] == "turn" and r["status"] == "done"]
    said = {(r["source"], r["message"], r["text"]) for r in ended}
    assert len(ended) == 2 and said == {("human", "", "answer to PERSON"), ("human", mid, "answer to OVERLAP")}, ended
    state = b.show()
    assert state["user_at"] and not state["turn"] and not state["busy"], {k: state[k] for k in ("user_at", "turn", "busy")}
    assert len(b.log("prompt")) == 1


def cut_short(b):
    for word in ("STOPPED", "BROKEN"):
        mid = b.ask(word)
        said = b.answer(mid)
        assert said == "answer to " + word, said
        assert [p["text"].split()[-1] for p in b.log("prompt")].count(word) == 2


def withdrawn(b):
    """A cancelled Request behind a person's turn is taken back. Their turn goes on."""
    mid = b.ask("WITHDRAWN")
    until(lambda: b.show()["user_at"])
    run("cancel", mid)
    typed = until(lambda: [r for r in read("history", b.name)["rows"] if r["event"] == "turn" and r["source"] == "human" and r["status"] == "done"], 15)
    assert typed[0]["text"] == "answer to PERSON", typed
    assert b.answer(b.ask("NEXT")) == "answer to NEXT"
    rows = json.dumps(read("history", b.name)["rows"])
    assert "answer to WITHDRAWN" not in rows and not b.log("interrupt")


def denied(b):
    mid = b.ask("APPROVE")
    item = b.approval()
    assert item["tool"] == "shell" and json.loads(item["detail"]) == {"resources": ["ls"]}, item
    run("deny", item["id"])
    assert b.answer(mid) == "The user declined this request."
    assert len(b.log("prompt")) == 1


def unsure(b):
    before = None
    for word in ("GONE", "UNSURE"):
        mid = b.ask(word + " APPROVE")
        item = b.approval()
        before = before or b.show()
        run("approve", item["id"])
        if word == "UNSURE":
            # The server failed to take the answer, so the person is asked again.
            again = until(lambda: [a for a in b.show()["approvals"] if a["id"] != item["id"]], 15)[0]
            run("approve", again["id"])
        assert b.answer(mid) == "once"
    after = b.show()
    assert before["host"] == after["host"] and before["session"] == after["session"] and not after["superseded"]


def twins(b):
    mid = b.ask("TWINS")
    asked = until(lambda: len(b.show()["approvals"]) == 2 and b.show()["approvals"], 15)
    run("approve", asked[0]["id"], "--session")
    assert b.answer(mid) == "always" and not b.show()["approvals"]
    # Both calls ran, so neither expired.
    assert not expired(b)


def expired(b):
    return [i for i in read("inbox")["items"] if i["kind"] == "approval-expired" and b.name in i["summary"]]


def subagent(b):
    """What a subagent asks outlives the turn. What the turn itself asked does not."""
    assert b.answer(b.ask("SUBAGENT")) == "started one"
    time.sleep(.6)
    item, = b.show()["approvals"]
    assert not expired(b), "expired while it waits"
    run("approve", item["id"])
    until(lambda: b.log("subagent") == ["once"])
    until(lambda: not b.show()["approvals"])
    assert not expired(b)
    # An interrupt leaves the subagent and its request alone, in OpenCode too.
    mid = b.ask("SUBAGENT HOLDING")
    item = b.approval()
    run("cancel", mid)
    until(lambda: not b.show()["turn"])
    time.sleep(.4)
    assert [a["id"] for a in b.show()["approvals"]] == [item["id"]] and not expired(b)
    run("approve", item["id"])
    until(lambda: b.log("subagent") == ["once"] * 2)
    b.ask("DROPPED")
    b.approval()
    until(lambda: expired(b))
    assert not b.show()["approvals"]


def tui(b):
    """A TUI takes over what waits, and gives back only what nobody answered there."""
    def attach():
        viewer = subprocess.Popen([cli, "attach", b.name, "--here"], cwd=home, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        until(lambda: (STATE / "tui").exists() and b.show()["attached"])
        until(lambda: not b.show()["pending"])
        return viewer

    def close(viewer):
        (STATE / "tui").unlink()
        viewer.wait(timeout=15)

    mid = b.ask("APPROVE")
    b.approval()
    close(attach())
    run("approve", b.approval()["id"])
    assert b.answer(mid) == "once"

    # They answer a new one and close the TUI at once, and the host hears of both together.
    viewer = attach()
    mid = b.ask("LATE")
    wait_for(STATE / "asked")
    time.sleep(.4)
    assert not b.show()["approvals"]
    host = b.show()["host"]
    os.kill(host, signal.SIGSTOP)
    try:
        (STATE / "answered").touch()
        close(viewer)
        time.sleep(.2)
    finally:
        os.kill(host, signal.SIGCONT)
    end = time.monotonic() + 1.5
    while time.monotonic() < end:
        assert not b.show()["approvals"], "asked again after its answer"
    (STATE / "finish").touch()
    assert b.answer(mid) == "once"
    assert not expired(b)


def form(b):
    mid = b.ask("FORM")
    assert "inbox" in b.answer(mid)
    items = read("inbox")["items"]
    assert any(i["kind"] == "dialog" and "Which one?" in i["summary"] for i in items), items


def select(b, text, *names):
    spans = [dict(kind="skill", target=n, harness="opencode", start=text.index("@" + n), end=text.index("@" + n) + len(n) + 1) for n in names]
    locator = home / "endpoint"
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(10)
        stream.connect(locator.read_text() if locator.exists() else str(home / "api.sock"))
        stream.sendall(json.dumps(dict(words=["send", b.name, "--ask", "--", text], cwd=str(home), pid=os.getpid(), mentions=spans)).encode() + b"\n")
        reply = json.loads(stream.makefile("rb").readline())
    assert not reply["code"], reply
    return reply["output"].strip()


def skills(b):
    for text, names, sent in (("@tdd then @review ONE", ("tdd", "review"), True), ("@tdd then @nope TWO", ("tdd", "nope"), False),
                              ("@refused THREE", ("refused",), False)):
        b.answer(select(b, text, *names))
        last = b.log("prompt")[-1]
        assert last.get("skills") == ([dict(id=n) for n in names] if sent else None), last
        assert ("already loaded" in last["text"]) == sent and ("Load each one" in last["text"]) != sent, last["text"]
    assert len(b.log("prompt")) == 4  # Only the refused one went twice.


def background(b):
    assert b.answer(b.ask("BACKGROUND")) == "answer to BACKGROUND"
    until(lambda: b.show()["background"])
    until(lambda: not b.show()["background"])
    turns = until(lambda: [r for r in read("history", b.name)["rows"] if r["event"] == "turn" and r["source"] == "harness" and r["status"] == "done"])
    assert turns[0]["text"] == "answer to RESULT" and not b.show()["user_at"]


def environment(b):
    b.answer(b.ask("HELLO"))
    sent, = b.log("environment")
    names, = b.log("names")
    assert sent == dict(REGENT_THREAD_ID=b.show()["id"], OPENCODE_CONFIG_CONTENT="{}"), sent
    assert names == list(NAMES[:4]), names


def model(b):
    """A Thread that nothing named a model for keeps the first one, whatever the default becomes."""
    b.answer(b.ask("ONE"))
    assert b.show()["model"] == "loop/first", b.show()["model"]
    (STATE / "default").write_text("second")
    host = b.show()["host"]
    run("set", b.name, "--instructions", "Be brief.")
    b.answer(b.ask("TWO"))
    assert b.show()["host"] != host and b.show()["model"] == "loop/first"
    assert b.log("model")[-1] == dict(providerID="loop", id="first"), b.log("model")


def tools(b):
    """A tool that failed is on record as such."""
    b.answer(b.ask("TOOLS"))
    ends = [(e["source"], e["text"]) for e in read("history", b.name)["rows"] if e["event"] == "tool-end"]
    assert ends == [("good", "shell"), ("bad", "tool failed")], ends


CASES = [overlap, cut_short, withdrawn, denied, unsure, twins, subagent, tui, form, skills, background, environment, model, tools]


def main():
    STATE.mkdir()
    tools = home / "fake"
    tools.mkdir()
    program = tools / "opencode"
    program.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(__file__).resolve()}" "$@"\n')
    program.chmod(0o755)
    os.environ["PATH"] = f"{tools}:{os.environ['PATH']}"
    wanted = [case for case in CASES if not sys.argv[1:] or case.__name__ in sys.argv[1:]]
    failed = []

    def check(case):
        try:
            case(Bot(case.__name__.replace("_", "-")))
        except Exception:
            failed.append(case.__name__)
            print(case.__name__, traceback.format_exc()[-900:], flush=True)

    with ThreadPoolExecutor(4) as pool:
        list(pool.map(check, wanted))
    assert not failed, failed


main()
