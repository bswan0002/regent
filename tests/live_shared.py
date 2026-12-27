"""Join a working Codex or OpenCode session from its real TUI, answer it there, and leave it.

    python3 tests/live_shared.py [codex] [opencode] [--only NAME] [--jobs N]

Exits 77 when a case could not run here, such as inside another sandbox, and no case failed.
Each case has its own process, store and provider, so N of them run side by side.
Uses the isolated profile and loopback provider of live.py. Every key goes to a PTY this file opened.
"""
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import live
from harness_pty import NativeUI

ROW = re.compile(r"SHARED_([A-Z]+[0-9]*)")
CHILD = re.compile(r"CHILD_([A-Z]+[0-9]*)")
open_gates = {}
called = set()
requests = []
# What `live.codex_sandbox` exits with.
BLOCKED = 77


def main_turn(req):
    """Titles and summaries carry the prompt too, but no tools."""
    return bool(req.get("tools"))


def script(messages):
    data = json.dumps(messages)
    keys = ROW.findall(data) or CHILD.findall(data)
    return "ack " + keys[-1] if keys else "ack NONE"


class Provider(live.Model):
    def send_tool(self, req, answer):
        key = answer.removeprefix("ack ")
        if not main_turn(req):
            return None
        requests.append(key)
        if key.startswith("HOLD"):
            open_gates.setdefault(key, threading.Event()).wait(60)
        if not key.startswith(("GATE", "FORM", "SPAWN")) or key in called:
            return None
        called.add(key)
        if key.startswith("SPAWN"):
            return "subagent", dict(agent="general", description="Scratch child", prompt="CHILD_GATE" + key[5:])
        if key.startswith("FORM"):
            return "question", dict(questions=[dict(question="Which one?", header="Pick", options=[
                dict(label="First", description="One"), dict(label="Second", description="Two")])])
        # Outside the read-only set, so every manual mode asks.
        command = f"touch proof-{key}"
        names = [t.get("name") or t.get("function", {}).get("name") for t in req["tools"]]
        for name, args in (("exec_command", dict(cmd=command, login=False)), ("shell", dict(command=command)),
                           ("bash", dict(command=command, description="Write a scratch proof"))):
            if name in names:
                return name, args
        raise AssertionError(names)


class Case:
    def __init__(self, harness, r, project, env):
        self.harness, self.r, self.project, self.env = harness, r, project, env
        self.ui = None
        self.allowed = set()

    def show(self):
        return json.loads(self.r("show", "pilot"))

    def message(self, mid):
        return json.loads(self.r("show", mid))

    def ask(self, key, *args):
        return self.r("send", "pilot", "SHARED_" + key, "--ask", *args)

    def approvals(self):
        return json.loads(self.r("inbox", "--json"))["approvals"]

    def refused(self, *words):
        done = subprocess.run([str(live.REGENT), *words], cwd=self.project, env=self.env, capture_output=True, text=True, timeout=20)
        assert done.returncode, (words, done.stdout)
        return done.stderr

    def expired(self):
        return [a for a in json.loads(self.r("_inbox", "--json"))["items"] if a["kind"] == "approval-expired"]

    def turns(self):
        return [e for e in json.loads(self.r("history", "pilot", "--json", "--limit", "128"))["rows"] if e["event"] == "turn"]

    def until(self, fn, seconds=25):
        """Keep reading the PTY, or a full terminal buffer would stall the TUI."""
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if self.ui:
                self.ui.pump(.1)
            else:
                time.sleep(.1)
            value = fn()
            if value:
                return value
        screen = re.sub(r"\s+", " ", self.ui.text)[-900:] if self.ui else ""
        state = {k: v for k, v in self.show().items() if k in ("busy", "begun", "turn", "turn_origin", "attached", "approvals", "trouble", "pending", "stopped")}
        raise AssertionError((self.harness, state, requests[-8:], screen))

    def settle(self, seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if self.ui:
                self.ui.pump(.1)
            else:
                time.sleep(.1)

    def done(self, mid, key):
        self.until(lambda: self.message(mid)["state"] in ("Done", "Failed") or (self.allowed and self.retries()))
        assert not (self.allowed and self.retries()), f"{key}: asked to run again without a sandbox"
        got = self.r("wait", mid, "--timeout", "5")
        assert got == "ack " + key, (key, got[:300])

    def attach(self):
        self.ui = NativeUI(live.REGENT, self.project, self.env, self.r, self.harness)
        self.until(lambda: self.show()["attached"])
        self.esc_at = 0
        self.drawn = False
        self.settle(1.5)

    def close(self):
        ui, self.ui = self.ui, None
        if ui:
            ui.close()
            live.until(lambda: not self.show()["attached"])

    def seen(self, *words, seconds=25):
        """A redraw may place words apart, so compare without white space."""
        def visible():
            text = re.sub(r"\s+", "", self.ui.text)
            return any(w.replace(" ", "") in text for w in words)
        self.until(visible, seconds)

    def key(self, data):
        os.write(self.ui.master, data)

    def type(self, text):
        if not self.drawn:
            # Keys sent before the composer is on screen are lost.
            self.seen("›" if self.harness == "codex" else "ctrl+p commands")
            self.settle(.8)
            self.drawn = True
        self.ui.text = ""
        for byte in text.encode():
            self.key(bytes([byte]))
            self.settle(.03)
        self.settle(.8)
        self.key(b"\r")

    def native_dialog(self):
        self.seen("Would you like to run", "Permission required")
        self.settle(.6)

    def once(self, key, asked):
        """Codex can ask to run a command again without its sandbox. No check may allow that."""
        asked = re.sub(r"\s+", "", asked)
        assert "withoutsandbox" not in asked and "proof-" + key in asked, (key, asked[-600:])
        assert key not in self.allowed, f"{key} asked twice"
        self.allowed.add(key)

    def allow(self, key):
        """Allows, in the TUI, the one request that is on its screen."""
        self.once(key, self.ui.text)
        self.ui.text = ""
        self.key(b"y" if self.harness == "codex" else b"\r")

    def approve(self, key, item):
        self.once(key, item["detail"])
        self.r("approve", item["id"])

    def retries(self):
        return (self.ui and "withoutsandbox" in re.sub(r"\s+", "", self.ui.text)) or any(live.unsandboxed(a) for a in self.approvals())

    def esc(self):
        """Each TUI only stops a turn that it shows as running. OpenCode asks twice."""
        if self.harness == "opencode":
            # Its count of Esc keys goes back to 0 five seconds after each key, also between two later ones.
            self.settle(max(.8, self.esc_at + 6 - time.monotonic()))
            self.ui.text = ""
            self.key(b"\x1b")
            self.seen("again to interrupt", "again", seconds=5)
        else:
            self.settle(.8)
        self.key(b"\x1b")
        self.esc_at = time.monotonic()

    def proof(self, key):
        return (self.project / f"proof-{key}").exists()

    def same_server(self, start):
        now = self.show()
        for field in ("host", "pid", "session"):
            assert start[field] == now[field], (field, start[field], now[field])


def joins_active_turn(c):
    """A TUI joins work in progress. Steers, restarts and the answer all stay on one server."""
    mid = c.ask("HOLD1")
    c.until(lambda: "HOLD1" in open_gates and c.show()["begun"])
    start = c.show()
    c.attach()
    c.seen("SHARED_HOLD1")
    assert c.show()["turn"] and c.message(mid)["state"] == "Running"
    c.r("daemon", "restart")
    c.same_server(start)
    assert c.show()["attached"]
    c.r("send", "pilot", "SHARED_STEER1", "--mode", "steer")
    c.until(lambda: not c.show()["pending"])
    c.settle(.4)
    open_gates["HOLD1"].set()
    c.done(mid, "STEER1")
    c.seen("ack STEER1")
    assert requests.count("HOLD1") == 1, requests
    c.done(c.ask("NEXT1"), "NEXT1")
    c.seen("ack NEXT1")
    c.close()
    c.done(c.ask("AFTER1"), "AFTER1")
    c.same_server(start)


def closes_mid_turn(c):
    """Closing the TUI cuts neither a delivered nor a typed turn, also through a daemon restart."""
    c.done(c.ask("WARM2"), "WARM2")
    start = c.show()
    c.attach()
    mid = c.ask("HOLD2")
    c.until(lambda: "HOLD2" in open_gates)
    c.close()
    c.r("daemon", "restart")
    assert c.message(mid)["state"] == "Running"
    open_gates["HOLD2"].set()
    c.done(mid, "HOLD2")
    c.attach()
    c.type("SHARED_HOLD3")
    c.until(lambda: "HOLD3" in open_gates and c.show()["busy"])
    queued = c.ask("QUEUED3")
    c.close()
    c.r("daemon", "restart")
    assert c.show()["busy"] and c.message(queued)["state"] == "Queued"
    open_gates["HOLD3"].set()
    c.done(queued, "QUEUED3")
    assert requests.count("HOLD2") == requests.count("HOLD3") == 1, requests
    typed = [t for t in c.turns() if t["source"] == "human" and not t["message"]]
    assert typed and typed[-1]["status"] == "done" and typed[-1]["text"] == "ack HOLD3", typed
    c.same_server(start)


def native_approval(c):
    """An attached TUI asks. Regent raises nothing, and a daemon restart does not change that."""
    c.done(c.ask("WARM4"), "WARM4")
    start = c.show()
    c.attach()
    mid = c.ask("GATE4")
    c.native_dialog()
    assert not c.approvals() and not c.show()["approvals"]
    c.r("daemon", "restart")
    c.settle(.6)
    assert not c.approvals() and not c.proof("GATE4")
    c.allow("GATE4")
    c.done(mid, "GATE4")
    assert c.proof("GATE4") and not c.approvals()
    c.close()
    assert not c.approvals()
    c.same_server(start)


def approval_follows_the_terminal(c):
    """One request keeps one approval while a TUI comes and goes."""
    mid = c.ask("GATE5")
    first, = c.until(c.approvals)
    c.attach()
    c.native_dialog()
    c.close()
    c.settle(.6)
    rows = c.approvals()
    assert [r["id"] for r in rows] == [first["id"]] and rows[0]["tool"] == first["tool"], (first, rows)
    c.attach()
    c.native_dialog()
    c.allow("GATE5")
    c.done(mid, "GATE5")
    assert c.proof("GATE5") and not c.approvals()
    # Opened by a TUI and left there, it is Regent's to ask.
    mid = c.ask("GATE6")
    c.native_dialog()
    assert not c.approvals()
    c.close()
    item, = c.until(c.approvals)
    assert item["tool"] == first["tool"], item
    c.approve("GATE6", item)
    c.done(mid, "GATE6")
    assert c.proof("GATE6")


def typed_approval_after_close(c):
    """A turn the person typed outlives their TUI, so its approval must reach them in Regent."""
    c.done(c.ask("WARM7"), "WARM7")
    c.attach()
    c.type("SHARED_GATE7")
    c.native_dialog()
    assert not c.approvals()
    c.close()
    item, = c.until(c.approvals)
    c.approve("GATE7", item)
    c.until(lambda: not c.show()["busy"] or c.retries())
    assert not c.retries(), "GATE7: asked to run again without a sandbox"
    assert c.proof("GATE7")
    assert c.turns()[-1]["status"] == "done", c.turns()[-1]


def escape(c):
    """The person's Esc ends the turn. Their stop holds the inbox until they speak."""
    c.done(c.ask("WARM8"), "WARM8")
    start = c.show()
    c.attach()
    c.type("SHARED_HOLD8")
    c.until(lambda: "HOLD8" in open_gates and c.show()["busy"])
    waiting = c.r("send", "pilot", "SHARED_LATER8", actor=None)
    c.esc()
    c.until(lambda: not c.show()["busy"])
    open_gates["HOLD8"].set()
    assert c.turns()[-1]["status"] == "interrupted", c.turns()[-1]
    c.settle(1.5)
    assert c.message(waiting)["state"] == "Queued" and "LATER8" not in requests, requests
    c.type("SHARED_SPEAK8")
    c.until(lambda: c.message(waiting)["state"] == "Done")
    # On a delivered turn, the Request stays open and is not asked a second time.
    mid = c.ask("HOLD9")
    c.until(lambda: "HOLD9" in open_gates and c.show()["begun"])
    c.esc()
    c.until(lambda: not c.show()["begun"])
    open_gates["HOLD9"].set()
    c.settle(1.5)
    assert requests.count("HOLD9") == 1, requests
    assert c.message(mid)["state"] == "Waiting" and c.turns()[-1]["status"] == "interrupted", c.turns()[-1]
    c.r("cancel", mid)
    c.close()
    c.done(c.ask("AFTER9"), "AFTER9")
    c.same_server(start)


def reaches_a_typed_turn(c):
    """A steer joins the turn the person typed. A now message ends it. Neither answers a Request."""
    c.done(c.ask("WARM10"), "WARM10")
    start = c.show()
    c.attach()
    c.type("SHARED_HOLD10")
    c.until(lambda: "HOLD10" in open_gates and c.show()["busy"])
    note = c.r("send", "pilot", "SHARED_STEER10", "--mode", "steer")
    c.until(lambda: c.show()["turn"] and not c.show()["pending"])
    c.settle(.4)
    open_gates["HOLD10"].set()
    c.until(lambda: c.message(note)["state"] == "Done")
    c.until(lambda: not c.show()["busy"])
    last = c.turns()[-1]
    assert last["source"] == "human" and last["status"] == "done" and last["text"] == "ack STEER10", last
    c.type("SHARED_HOLD11")
    c.until(lambda: "HOLD11" in open_gates and c.show()["busy"])
    c.done(c.ask("NOW11", "--now"), "NOW11")
    open_gates["HOLD11"].set()
    ended = [t["status"] for t in c.turns() if t["source"] == "human" and not t["message"]]
    assert ended[-1] == "interrupted", ended
    c.close()
    c.same_server(start)


def server_dies(c):
    """The TUI leaves with its server. The next Message starts another on the same session."""
    c.done(c.ask("WARM12"), "WARM12")
    start = c.show()
    c.attach()
    c.type("SHARED_HOLD12")
    c.until(lambda: "HOLD12" in open_gates and c.show()["busy"])
    # The pid comes from this case's own private store.
    os.kill(c.show()["pid"], signal.SIGKILL)
    c.until(lambda: not c.show()["attached"])
    c.until(lambda: c.ui.child.poll() is not None)
    open_gates["HOLD12"].set()
    c.close()
    assert not c.show()["busy"] and c.turns()[-1]["status"] == "crashed", c.turns()[-1]
    c.done(c.ask("AFTER12"), "AFTER12")
    now = c.show()
    assert now["session"] == start["session"] and now["host"] != start["host"]


def dialog_after_close(c):
    """A question the TUI never answered cannot hold a headless turn."""
    if c.harness == "codex":
        return "skipped: this client offers the model no question tool in manual mode"
    c.done(c.ask("WARM13"), "WARM13")
    c.attach()
    mid = c.ask("FORM13")
    c.seen("Which one?")
    assert c.message(mid)["state"] == "Running"
    c.close()
    c.done(mid, "FORM13")


def withdraws_behind_a_typed_turn(c):
    """Cancelling input that is queued behind the person's turn takes it back. Their turn goes on."""
    c.done(c.ask("WARM14"), "WARM14")
    start = c.show()
    c.attach()
    # A pause of this case's own host holds back the news that the person typed.
    os.kill(start["host"], signal.SIGSTOP)
    try:
        c.type("SHARED_HOLD14")
        c.until(lambda: "HOLD14" in open_gates)
        mid = c.ask("QUEUED14")
        c.until(lambda: c.message(mid)["state"] == "Running")
    finally:
        os.kill(start["host"], signal.SIGCONT)
    c.until(lambda: c.show()["busy"] and not c.show()["pending"])
    assert c.show()["turn"] == [mid] and c.show()["turn_origin"] == "human", c.show()["turn"]
    c.settle(.6)
    c.r("cancel", mid)
    if c.harness == "codex":
        # The host sent this input before it knew of the person's turn. Codex answers both in that turn and
        # cannot take one back, so the turn goes on. tests/codex_driver.py covers what waits in its queue.
        c.settle(1)
        open_gates["HOLD14"].set()
        c.until(lambda: not c.show()["busy"] and not c.show()["turn"] and not c.show()["pending"])
        ended = c.turns()[-1]
        assert ended["status"] == "done" and not ended["message"] and ended["text"].startswith("ack "), ended
        assert c.message(mid)["state"] == "Cancelled"
        c.done(c.ask("NEXT14"), "NEXT14")
        c.same_server(start)
        return
    c.until(lambda: not c.show()["turn"] and not c.show()["pending"])
    c.settle(1)
    now = c.show()
    assert now["busy"] and now["turn_origin"] == "human", now["turn_origin"]
    assert not [t for t in c.turns() if not t["message"]], c.turns()
    open_gates["HOLD14"].set()
    c.until(lambda: not c.show()["busy"])
    ended = [(t["status"], t["text"]) for t in c.turns() if not t["message"]]
    assert ended == [("done", "ack HOLD14")], ended
    c.done(c.ask("NEXT14"), "NEXT14")
    assert "QUEUED14" not in requests, requests
    c.close()
    c.same_server(start)


def typed_approval_expires(c):
    """An approval of a typed turn expires with its server, but not when Regent stops the turn."""
    c.done(c.ask("WARM15"), "WARM15")
    c.attach()
    c.type("SHARED_GATE15")
    c.native_dialog()
    c.close()
    c.until(c.approvals)
    c.done(c.ask("NOW15", "--now"), "NOW15")
    assert not c.approvals() and not c.expired() and not c.proof("GATE15")
    c.attach()
    c.type("SHARED_GATE16")
    c.native_dialog()
    c.close()
    old, = c.until(c.approvals)
    # The pid comes from this case's own private store.
    os.kill(c.show()["pid"], signal.SIGKILL)
    c.until(c.expired)
    assert not c.approvals() and not c.show()["busy"] and not c.proof("GATE16")
    assert "not pending" in c.refused("approve", old["id"])
    c.done(c.ask("SPEAK16"), "SPEAK16")
    assert not c.expired()


def subagent_approval_outlives_turns(c):
    """A subagent asks after its root turn. That stays one open approval through later turns."""
    if c.harness == "codex":
        return "skipped: Codex ends a subagent's requests with the turn"
    mid = c.ask("SPAWN17")
    first, = c.until(c.approvals)
    assert "proof-GATE17" in first["detail"], first
    c.until(lambda: not c.show()["turn"] and not c.show()["busy"])
    c.done(c.ask("NEXT17"), "NEXT17")
    c.attach()
    c.native_dialog()
    c.close()
    c.r("daemon", "restart")
    c.done(c.ask("LATER17"), "LATER17")
    c.settle(.6)
    assert [a["id"] for a in c.approvals()] == [first["id"]] and not c.expired(), (first, c.approvals(), c.expired())
    c.approve("GATE17", first)
    c.until(lambda: c.proof("GATE17"))
    c.done(mid, "SPAWN17")
    assert not c.approvals() and not c.expired()


CASES = (joins_active_turn, closes_mid_turn, native_approval, approval_follows_the_terminal,
         typed_approval_after_close, escape, reaches_a_typed_turn, server_dies, dialog_after_close,
         withdraws_behind_a_typed_turn, typed_approval_expires, subagent_approval_outlives_turns)

# These let Codex run a command, so its own sandbox has to work. The others allow nothing.
RUNS_COMMANDS = (native_approval, approval_follows_the_terminal, typed_approval_after_close)


def can_run_ps():
    """A daemon that starts just after a TUI closed asks ps about its job. A sandbox can refuse ps, which is setuid."""
    try:
        subprocess.run(["/bin/ps", "-o", "pid=", "-p", str(os.getpid())], capture_output=True, check=True, timeout=12)
    except PermissionError as error:
        print("BLOCKED: ps cannot run here:", error, flush=True)
        raise SystemExit(BLOCKED)


def run(harness, case):
    with live.scratch(harness) as (r, project, env):
        if harness == "codex" and case in RUNS_COMMANDS:
            live.codex_sandbox(project, env)
        if case is closes_mid_turn:
            can_run_ps()
        extra = ["--model", "loop/fixture"] if harness == "opencode" else []
        r("new", "pilot", "-H", harness, "--permission-mode", "manual", *extra)
        c = Case(harness, r, project, env)
        try:
            note = case(c)
        finally:
            for gate in open_gates.values():
                gate.set()
            c.close()
    print(harness, case.__name__, note or "ok", flush=True)


def main(args):
    names = [case.__name__ for case in CASES]
    if "--only" in args:
        names = [args[args.index("--only") + 1]]
    jobs = int(args[args.index("--jobs") + 1]) if "--jobs" in args else 3
    work = [(h, n) for h in [a for a in args if a in ("codex", "opencode")] or ("codex", "opencode") for n in names]
    if len(work) == 1:
        harness, name = work[0]
        live.script, live.Model = script, Provider
        run(harness, next(case for case in CASES if case.__name__ == name))
        return 0

    def one(item):
        done = subprocess.run([sys.executable, __file__, item[0], "--only", item[1]], capture_output=True, text=True)
        out = done.stdout.strip().splitlines()
        if done.returncode == BLOCKED:
            out = [f"{item[0]} {item[1]} {out[-1]}"]
        print(*out[-1:] if done.returncode in (0, BLOCKED) else [*out, done.stderr[-2500:], f"{item} FAILED"], sep="\n", flush=True)
        return done.returncode

    with ThreadPoolExecutor(jobs) as pool:
        codes = set(pool.map(one, work)) - {0}
    # A case that could not run is no pass, and no failure of Regent's either.
    return 0 if not codes else BLOCKED if codes == {BLOCKED} else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
