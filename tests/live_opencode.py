"""The OpenCode driver on the real `opencode`, with the scripted loopback model of live.py.

    python3 tests/live_opencode.py [skills|approvals|abort|settings|background|model|subagent|crossing]...

The model does what the newest prompt says: `TOOL name {json}` calls that tool, `HOLD` waits for
the test, a subagent's `LINGER` too, and anything else is answered with `ack` and the prompt's `#word`.
"""
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import threading
import time

import live
from live import until

requests = []
held = threading.Event()
go = threading.Event()
linger = threading.Event()


def words(message):
    body = message.get("content")
    return body if isinstance(body, str) else "\n".join(part.get("text") or "" for part in body or [])


def script(messages):
    last = messages[-1]
    if last["role"] == "tool":
        return "tool said " + words(last)[:400]
    text = words([m for m in messages if m["role"] == "user"][-1])
    if "LINGER" in text and "TOOL subagent" not in text:
        linger.wait(25)
    if "HOLD" in text and not go.is_set():
        held.set()
        go.wait(25)
    tag = re.findall(r"#(\w+)", text)
    return "ack " + (tag[-1] if tag else "nothing")


def send_tool(self, req, answer):
    messages = req["messages"]
    if req.get("tools"):
        requests.append(req)
    call = re.search(r"TOOL (\w+) (\{.*\})", words(messages[-1])) if messages[-1]["role"] == "user" else None
    return (call[1], json.loads(call[2])) if call and req.get("tools") else None


live.script = script
live.Model.send_tool = send_tool


class Pilot:
    def __init__(self, r, project, env, mode, *extra):
        self.r, self.project, self.env = r, project, env
        r("new", "pilot", "-H", "opencode", "--model", "loop/fixture", "--permission-mode", mode, *extra)

    def show(self, name="pilot"):
        return json.loads(self.r("show", name))

    def ask(self, text, *args):
        return self.r("send", "pilot", text, "--ask", *args)

    def answer(self, mid):
        return self.r("wait", mid, "--timeout", "25")

    def approval(self):
        return until(lambda: self.show()["approvals"])[0]

    def select(self, text, *skills, steer=False):
        """What Chat's picker sends: the spans of the skills that the author selected."""
        spans, at = [], 0
        for name in skills:
            at = text.index("@" + name, at)
            spans.append(dict(kind="skill", target=name, harness="opencode", start=at, end=at + len(name) + 1))
            at += len(name) + 1
        home = Path(self.env["REGENT_HOME"])
        locator = home / "endpoint"
        with socket.socket(socket.AF_UNIX) as stream:
            stream.settimeout(10)
            stream.connect(locator.read_text() if locator.exists() else str(home / "api.sock"))
            stream.sendall(json.dumps(dict(words=["send", "pilot", *(["--mode", "steer"] if steer else ["--ask"]), "--", text],
                                           cwd=str(self.project), pid=os.getpid(), mentions=spans)).encode() + b"\n")
            reply = json.loads(stream.makefile("rb").readline())
        assert not reply["code"], reply
        return reply["output"].strip()


def newest(tag):
    """The newest request whose last user message carries `#tag`, and that message."""
    for req in reversed(requests):
        text = words([m for m in req["messages"] if m["role"] == "user"][-1])
        if "#" + tag in text:
            return text
    raise AssertionError((tag, [words(r["messages"][-1])[:200] for r in requests]))


def skills(p):
    for name in ("alpha", "beta", "gamma"):
        folder = p.project / ".opencode/skills" / name
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: A probe\n---\nBODY_{name}\n")
    # The first prompt meets a server that has not listed its skills yet.
    assert p.answer(p.select("Use @beta, then @alpha with @beta #first", "beta", "alpha", "beta")) == "ack first"
    text = newest("first")
    assert text.count("BODY_beta") == text.count("BODY_alpha") == 1 and "BODY_gamma" not in text, text
    assert text.index("BODY_beta") < text.index("BODY_alpha") and "already loaded" in text
    assert "Use `beta`, then `alpha` with `beta` #first" in text
    print("opencode loaded two skills in the author's order on a new server's first prompt", flush=True)

    outer = p.ask("HOLD #outer")
    assert held.wait(20)
    p.select("Also @gamma #steered", "gamma", steer=True)
    until(lambda: not p.show()["pending"])
    go.set()
    assert p.answer(outer) == "ack steered"
    assert "BODY_gamma" in newest("steered")
    print("opencode loaded a steered skill", flush=True)

    before = p.show()
    assert p.answer(p.select("Use @alpha and @nope #missing", "alpha", "nope")) == "ack missing"
    text = newest("missing")
    assert "BODY_alpha" not in text and "Load each one" in text and "already loaded" not in text, text
    # Listed, but OpenCode cannot read it any more, so it refuses the prompt.
    (p.project / ".opencode/skills/alpha/SKILL.md").unlink()
    assert p.answer(p.select("Use @alpha #refused", "alpha")) == "ack refused"
    text = newest("refused")
    print("opencode with a deleted skill file:", "native" if "already loaded" in text else "text", flush=True)
    after = p.show()
    assert before["host"] == after["host"] and before["session"] == after["session"]
    print("opencode sent every skill as text when it lacked one, on the same host", flush=True)


def shell(command, tag):
    return "TOOL shell " + json.dumps(dict(command=command, description="probe")) + " #" + tag


def approvals(p):
    mid = p.ask(shell("echo ran-$((40+2)); command -v git; echo $HOME; echo config=$OPENCODE_CONFIG_CONTENT", "once"))
    item = p.approval()
    assert item["tool"] == "shell" and "ran-" in item["detail"] and "sessionID" not in item["detail"], item
    p.r("approve", item["id"])
    said = p.answer(mid)
    assert "ran-42" in said and "/git" in said and p.env["HOME"] in said and "loop" in said, said
    assert "_opencode" not in said and '"mcp"' not in said, said
    print("opencode ran an approved command in its own environment", flush=True)

    # With no reason the model still has to read one, or OpenCode ends the turn and Regent repeats it.
    mid = p.ask(shell("echo never", "bare"))
    p.r("deny", p.approval()["id"])
    assert "declined" in p.answer(mid)
    mid = p.ask(shell("echo never", "reason"))
    p.r("deny", p.approval()["id"], "Not on main")
    assert "Not on main" in p.answer(mid)
    print("opencode told the model why, with and without a reason, and went on", flush=True)

    mid = p.ask(shell("touch kept", "always"))
    p.r("approve", p.approval()["id"], "--session")
    assert "tool said" in p.answer(mid) and (p.project / "kept").exists()
    assert "tool said" in p.answer(p.ask(shell("touch kept", "again")))
    print("opencode did not ask again after a session approval", flush=True)

    mid = p.ask("TOOL question " + json.dumps(dict(questions=[dict(question="Which one?", header="Pick", options=[
        dict(label="A", description="a"), dict(label="B", description="b")])])) + " #form")
    assert "inbox" in p.answer(mid)
    items = json.loads(p.r("inbox", "--json"))["items"]
    assert any(i["kind"] == "dialog" and "Which one?" in i["summary"] for i in items), items
    print("opencode's question reached the inbox and the turn went on", flush=True)


def abort(p):
    before = None
    mid = p.ask(shell("echo never", "gate"))
    p.approval()
    before = p.show()
    urgent = p.ask("urgent #urgent", "--now")
    assert p.answer(urgent) == "ack urgent"
    # The interrupted request comes back, as input that this session has already read.
    assert p.answer(mid) == "ack nothing" and not p.show()["approvals"]
    held.clear()
    mid = p.ask("HOLD #stuck")
    assert held.wait(20)
    p.r("cancel", mid)
    until(lambda: not p.show()["turn"])
    go.set()
    assert p.answer(p.ask("next #next")) == "ack next"
    after = p.show()
    for key in ("host", "pid", "session"):
        assert before[key] == after[key], key
    print("opencode aborted at an approval and mid-answer, and went on in the same process", flush=True)


def settings(p):
    assert p.answer(p.ask("start #start")) == "ack start"
    before = p.show()
    held.clear()
    mid = p.ask("HOLD #live")
    assert held.wait(20)
    # While a turn runs: OpenCode takes each at once, for its next step.
    p.r("set", "pilot", "--permission-mode", "bypassPermissions", "--effort", "low")
    until(lambda: not p.show()["pending"])
    go.set()
    assert p.answer(mid) == "ack live"
    assert "tool said" in p.answer(p.ask(shell("touch free", "free")))
    assert (p.project / "free").exists() and requests[-1].get("reasoning_effort") == "low", requests[-1].keys()
    p.r("set", "pilot", "--model", "loop/alternative")
    assert p.answer(p.ask("model #model")) == "ack model"
    assert requests[-1]["model"] == "alternative" and requests[-1].get("reasoning_effort") == "low"
    p.r("set", "pilot", "--clear-effort", "--permission-mode", "plan")
    said = p.answer(p.ask("TOOL write " + json.dumps(dict(path="plan.txt", content="x")) + " #plan"))
    assert not (p.project / "plan.txt").exists(), said
    assert requests[-1]["model"] == "alternative" and "reasoning_effort" not in requests[-1]
    p.r("set", "pilot", "--permission-mode", "manual")
    mid = p.ask(shell("touch asked", "asked"))
    p.r("approve", p.approval()["id"])
    p.answer(mid)
    after = p.show()
    assert (p.project / "asked").exists()
    for key in ("host", "pid", "session"):
        assert before[key] == after[key], key
    print("opencode took permission, effort and model changes live, in one process", flush=True)


def background(p):
    refills = p.show()["user_at"]
    mid = p.ask("TOOL shell " + json.dumps(dict(command="sleep 6; echo bg", description="bg", background=True)) + " #bg")
    assert "background" in p.answer(mid)
    until(lambda: p.show()["background"])
    until(lambda: not p.show()["background"], 30)
    until(lambda: any(t["source"] == "harness" for t in turns(p)), 20)
    assert p.show()["user_at"] == refills
    print("opencode stayed warm for a background shell, and its result was no person's turn", flush=True)


def subagent(p):
    """A subagent works in the background, so what it asks outlives the turn, and an interrupt."""
    def expired():
        return [i for i in json.loads(p.r("inbox", "--json"))["items"] if i["kind"] == "approval-expired"]

    task = "TOOL shell " + json.dumps(dict(command="touch child", description="child"))
    p.answer(p.ask("TOOL subagent " + json.dumps(dict(agent="general", description="child", prompt=task, background=True)) + " #sub"))
    item = p.approval()
    held.clear()
    mid = p.ask("HOLD #cut")
    assert held.wait(20)
    p.r("cancel", mid)
    until(lambda: not p.show()["turn"])
    go.set()
    assert p.answer(p.ask("next #next")) == "ack next"
    assert [a["id"] for a in p.show()["approvals"]] == [item["id"]] and not expired()
    p.r("approve", item["id"])
    until(lambda: (p.project / "child").exists(), 15)
    until(lambda: not p.show()["approvals"])
    assert not expired()
    print("opencode kept a subagent's approval past two turns and an interrupt, and ran its call", flush=True)


def crossing(p):
    """A subagent asks while the main turn is being interrupted. The person can still answer it."""
    task = "LINGER TOOL shell " + json.dumps(dict(command="touch crossed", description="child"))
    p.answer(p.ask("TOOL subagent " + json.dumps(dict(agent="general", description="child", prompt=task, background=True)) + " #sub"))
    held.clear()
    mid = p.ask("HOLD #cut")
    assert held.wait(20)
    host = p.show()["host"]
    os.kill(host, signal.SIGSTOP)
    try:
        p.r("cancel", mid)  # The host cannot take it yet, so the turn is still being interrupted.
        linger.set()
        time.sleep(2)  # The subagent's request reaches the stopped host's socket.
        assert not p.show()["approvals"]
    finally:
        os.kill(host, signal.SIGCONT)
    item = p.approval()
    until(lambda: not p.show()["turn"])
    time.sleep(.5)
    assert [a["id"] for a in p.show()["approvals"]] == [item["id"]]
    p.r("approve", item["id"])
    until(lambda: (p.project / "crossed").exists(), 15)
    print("opencode kept the request of a subagent that asked during an interrupt, and ran its call", flush=True)


def model(p):
    def ran(name, tag):
        p.r("wait", p.r("send", name, "#" + tag, "--ask"), "--timeout", "25")
        return requests[-1]["model"], p.show(name)["model"]

    for name in ("first", "later"):
        p.r("new", name, "-H", "opencode")
    assert not p.show("first")["model"]
    assert ran("first", "one") == ("fixture", "loop/fixture")
    # The user's default changes: the daemon and every server after it get this.
    config = json.loads(p.env["OPENCODE_CONFIG_CONTENT"])
    p.env["OPENCODE_CONFIG_CONTENT"] = json.dumps(dict(config, model="loop/alternative"))
    p.r("daemon", "restart")
    p.r("set", "first", "--instructions", "Be brief.")
    assert ran("first", "two") == ("fixture", "loop/fixture")
    assert ran("later", "three") == ("alternative", "loop/alternative")
    print("opencode named its own model, and the Thread kept it when the user's default changed", flush=True)


def turns(p):
    rows = json.loads(p.r("history", "pilot", "--json", "--limit", "128"))["rows"]
    return [row for row in rows if row["event"] == "turn"]


CASES = dict(skills=(skills, "auto"), approvals=(approvals, "manual"), abort=(abort, "manual"),
             settings=(settings, "manual"), background=(background, "bypassPermissions"), model=(model, "manual"),
             subagent=(subagent, "manual"),
             crossing=(crossing, "manual"))


def main():
    names = sys.argv[1:] or list(CASES)
    sys.argv[1:] = ["--settings"] if {"settings", "model"} & set(names) else []  # Gives live.py a second model.
    if len(names) > 1:
        # live.py keeps its state in the module, so each case has a process of its own.
        runs = [(name, subprocess.Popen([sys.executable, __file__, name])) for name in names]
        failed = [name for name, run in runs if run.wait()]
        sys.exit(f"failed: {failed}" if failed else 0)
    case, mode = CASES[names[0]]
    with live.scratch("opencode") as (r, project, env):
        try:
            case(Pilot(r, project, env, mode))
        finally:
            go.set()


if __name__ == "__main__":
    main()
