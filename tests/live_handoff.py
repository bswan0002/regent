"""A native TUI taking over work and giving it back, on the scripted loopback provider.

python3 tests/live_handoff.py [claude] [pi] [CASE...]
Uses the private profile of live.scratch. Kills only the TUI and daemon it started.
"""
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

import harness_pty
import live

holding = set()
seen = []


def script(messages):
    """HAND_x answers `ack x`. A held one waits, so that something else can end its turn."""
    data = json.dumps(messages)
    keys = re.findall(r"HAND_([A-Z]+)", data)
    if not keys:
        return "auxiliary"
    key = keys[-1]
    resumed = data.rfind("Continue where you left off") > data.rfind("HAND_" + key)
    seen.append(("resumed " if resumed else "") + key)
    # A headless answer right after its tool would beat the handoff it should lose to.
    if key in holding and not resumed and (key != "TOOL" or seen.count(key) > 1):
        live.slow.set()
        live.release.wait(40)
    return ("resumed " if resumed else "ack ") + key


native_tool = live.Model.send_tool


def send_tool(self, req, answer):
    project = self.server.project
    if answer != "ack TOOL" or (project / "tool-started").exists():
        return native_tool(self, req, answer)
    name = next((t["name"] for t in req.get("tools", []) if t["name"].lower() == "bash"), None)
    if not name:
        return None
    return name, dict(command="touch tool-started; sleep 4; touch tool-finished", description="Take a while")


live.script = script
live.Model.send_tool = send_tool


class Pilot:
    def __init__(self, r, project, env, harness):
        self.r, self.project, self.env, self.harness = r, project, env, harness
        self.ui = None

    def show(self):
        return json.loads(self.r("show", "pilot"))

    def message(self, mid):
        return json.loads(self.r("show", mid))

    def ask(self, key, *args):
        return self.r("send", "pilot", "HAND_" + key, "--ask", *args)

    def answer(self, mid, expected):
        # pi stops when nobody reads its terminal, so keep reading while this waits.
        if self.ui:
            self.ui.wait(lambda: self.message(mid)["state"] in ("Done", "Failed"), seconds=30)
        got = self.r("wait", mid, "--timeout", "30", check=False)
        assert got == expected, (expected, got[:400], self.message(mid)["state"], seen[-6:])

    def open(self):
        self.ui = harness_pty.NativeUI(live.REGENT, self.project, self.env, self.r, self.harness)
        return self.ui

    def ready(self):
        ui = self.ui
        ui.wait(lambda: self.show()["attached"], seconds=30)
        if self.harness == "claude":
            ui.wait(lambda: self.show()["waiter"])
        self.settle(1.5)

    def settle(self, seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            self.ui.pump()

    def type(self, key):
        """Return once the provider holds the turn that a person typed."""
        live.slow.clear()
        before = self.show()["user_at"]
        for byte in ("HAND_" + key).encode():
            os.write(self.ui.master, bytes([byte]))
            self.settle(.04)
        self.settle(.8)
        os.write(self.ui.master, b"\r")
        self.settle(1.5)
        if self.show()["user_at"] <= before:
            os.write(self.ui.master, b"\r")
        self.ui.wait(lambda: self.show()["user_at"] > before)
        if key in holding:
            self.ui.wait(live.slow.is_set)
            assert self.show()["busy"]

    def gone(self):
        end = time.monotonic() + 20
        while self.show()["attached"]:
            assert time.monotonic() < end, "still attached"
            # At once when the terminal is gone.
            self.ui.pump()
            time.sleep(.1)
        live.release.set()
        # Its terminal is gone. Let the harness have what it still writes.
        ui, self.ui = self.ui, None
        end = time.monotonic() + 10
        while ui.child.poll() is None and time.monotonic() < end:
            ui.pump(.05)
        ui.close()

    def close(self):
        if self.ui:
            self.ui.close()
            self.ui = None
        live.release.clear()
        live.slow.clear()

    def turns(self):
        rows = json.loads(self.r("history", "pilot", "--json", "--limit", "128"))["rows"]
        return [(e["source"], e["status"]) for e in rows if e["event"] == "turn"]


def takes_over_tool(p):
    """Attach waits for the tool to finish, then its TUI answers the same Request."""
    holding.add("TOOL")
    mid = p.ask("TOOL")
    live.until((p.project / "tool-started").exists)
    p.open()
    p.ui.wait(lambda: "Waiting for" in p.ui.text)
    assert not (p.project / "tool-finished").exists() and p.show()["pid"]
    p.ui.wait(lambda: p.show()["attached"], seconds=30)
    assert (p.project / "tool-finished").exists()
    p.ui.wait(lambda: p.message(mid)["state"] == "Done", seconds=30)
    assert p.show()["attached"] and seen.count("TOOL") >= 1, seen
    p.answer(mid, "resumed TOOL")


def approval_pending(p):
    """A call that waits for a person makes no one else wait. Its turn goes on in the TUI."""
    mid = p.ask("TOOL")
    live.until(lambda: p.show()["approvals"])
    live.until(lambda: p.show()["using_tool"])
    start = time.monotonic()
    before = len(seen)
    p.open()
    p.ui.wait(lambda: not p.show()["pid"] or p.show()["attached"], seconds=30)
    took = time.monotonic() - start
    p.ui.wait(lambda: p.show()["attached"], seconds=30)
    assert took < 8, took
    assert "Waiting for" not in p.ui.text
    # The cut turn is over: its harness must not go on by itself until it is killed.
    assert "TOOL" not in seen[before:], f"{len(seen) - before} requests after the attach"
    p.answer(mid, "resumed TOOL")
    shown = json.loads(p.r("inbox", "--json"))
    assert not shown["approvals"] and "approval" not in json.dumps(shown["items"]), shown["items"]
    assert not (p.project / "tool-started").exists()


def typed_then_detached(p):
    """A turn that a person typed goes on headless, before the mail that waited."""
    holding.add("TYPED")
    p.open()
    p.ready()
    p.type("TYPED")
    later = p.ask("LATER")
    p.r("detach", "pilot")
    p.gone()
    p.answer(later, "ack LATER")
    assert "resumed TYPED" in seen and seen.index("resumed TYPED") < seen.index("LATER"), seen
    assert ("human", "interrupted") in p.turns(), p.turns()


def typed_then_crashed(p):
    holding.add("CRASH")
    p.open()
    p.ready()
    p.type("CRASH")
    os.kill(p.show()["pid"], signal.SIGKILL)
    p.gone()
    live.until(lambda: "resumed CRASH" in seen)
    live.until(lambda: not p.show()["turn"])


def delegated_then_closed(p):
    """The terminal goes away while its TUI serves a Request."""
    holding.add("SERVED")
    p.open()
    p.ready()
    mid = p.ask("SERVED")
    p.ui.wait(lambda: live.slow.is_set() and p.show()["begun"])
    # What a closed pane does to its foreground job.
    os.killpg(p.ui.child.pid, signal.SIGHUP)
    p.gone()
    p.answer(mid, "resumed SERVED")


def stopped_then_closed(p):
    """Esc ends a turn for good. pi's holds what waits until the person speaks."""
    holding.add("STOPPED")
    p.open()
    p.ready()
    p.type("STOPPED")
    p.ui.write(b"\x1b")
    p.ui.wait(lambda: not p.show()["busy"])
    live.release.set()
    p.r("detach", "pilot", "--force")
    p.gone()
    time.sleep(1.5)
    assert "resumed STOPPED" not in seen and not p.show()["turn"], seen
    p.answer(p.ask("AFTER"), "ack AFTER")


def visit_during_request(p):
    """A person interrupts a Request, says something else and leaves. It is still finished."""
    holding.add("VISIT")
    p.open()
    p.ready()
    mid = p.ask("VISIT")
    p.ui.wait(lambda: live.slow.is_set() and p.show()["begun"])
    p.ui.write(b"\x1b")
    p.ui.wait(lambda: p.message(mid)["state"] == "Waiting")
    live.release.set()
    p.settle(1)
    # Esc puts nothing back in the editor for a delivered prompt. Clear it in case.
    os.write(p.ui.master, b"\x15")
    p.type("ASIDE")
    p.ui.wait(lambda: not p.show()["busy"])
    assert p.message(mid)["state"] == "Waiting"
    p.r("detach", "pilot", "--force")
    p.gone()
    got = p.r("wait", mid, "--timeout", "30", check=False)
    assert got.startswith(("ack", "resumed")), (got, p.message(mid)["state"], seen)


def steered_in_tui(p):
    """pi takes a steer into the turn that a person typed. Claude's TUI cannot, and keeps it for later."""
    holding.add("BUSY")
    p.open()
    p.ready()
    p.type("BUSY")
    note = p.r("send", "pilot", "HAND_STEER", "--mode", "steer")
    if p.harness == "pi":
        p.ui.wait(lambda: p.message(note)["state"] == "Running")
        assert p.show()["turn_origin"] == "human"
    else:
        p.settle(1.5)
        assert p.message(note)["state"] == "Queued"
    p.settle(.5)
    live.release.set()
    p.ui.wait(lambda: p.message(note)["state"] == "Done")
    p.ui.wait(lambda: not p.show()["busy"])
    assert seen.count("STEER") == 1 and p.message(note)["deliveries"] == 1, seen
    p.answer(p.ask("NEXT"), "ack NEXT")


def interrupted_in_tui(p):
    """An urgent message aborts pi's turn. The Request that turn served comes back after it."""
    holding.add("CUT")
    p.open()
    p.ready()
    mid = p.ask("CUT")
    p.ui.wait(lambda: live.slow.is_set() and p.show()["begun"])
    urgent = p.ask("URGENT", "--now")
    p.answer(urgent, "ack URGENT")
    # Its continuation points at the session, where the urgent text is now the latest key.
    p.answer(mid, "resumed URGENT")
    assert not p.show()["stopped"] and p.show()["attached"]
    # The same for a person's turn, which stays ended.
    holding.add("MINE")
    p.type("MINE")
    p.answer(p.ask("AGAIN", "--now"), "ack AGAIN")
    assert "resumed MINE" not in seen and not p.show()["busy"], seen


def daemon_dies(p):
    """The TUI outlives the daemon, and a turn that ends meanwhile is not lost."""
    holding.add("DAEMON")
    p.open()
    p.ready()
    p.type("DAEMON")
    status = json.loads(p.r("daemon", "status", "--json"))
    os.kill(status["pid"], signal.SIGKILL)
    live.release.set()
    p.settle(4)
    # Nobody runs a command here. The attached wrapper brings its daemon back.
    p.ui.wait(lambda: not p.show()["busy"])
    assert p.ui.child.poll() is None and p.show()["attached"]
    p.answer(p.ask("BACK"), "ack BACK")
    assert "resumed DAEMON" not in seen


CASES = [takes_over_tool, approval_pending, typed_then_detached, typed_then_crashed, delegated_then_closed,
         stopped_then_closed, visit_during_request, steered_in_tui, interrupted_in_tui, daemon_dies]


def check(harness, names):
    failed = []
    for case in CASES:
        if names and case.__name__ not in names:
            continue
        if case is interrupted_in_tui and harness == "claude":
            print("skip claude interrupted_in_tui: its TUI cannot be interrupted from outside", flush=True)
            continue
        if case is approval_pending and harness == "pi":
            print("skip pi approval_pending: pi asks for no approvals", flush=True)
            continue
        holding.clear()
        seen.clear()
        with live.scratch(harness) as (r, project, env):
            extra = ["--model", "loop/claude-sonnet-4-6"] if harness == "pi" else []
            r("new", "pilot", "-H", harness, "--permission-mode",
              "manual" if case is approval_pending else "auto", *extra)
            harness_pty.prepare(harness, project, env)
            p = Pilot(r, project, env, harness)
            p.answer(p.ask("FIRST"), "ack FIRST")
            try:
                case(p)
                print("ok", harness, case.__name__, flush=True)
            except AssertionError as error:
                failed.append(case.__name__)
                state = {k: v for k, v in p.show().items() if k in ("busy", "begun", "turn", "turn_origin", "attached", "stopped", "trouble")}
                print("not ok", harness, case.__name__, state, p.turns()[-6:], seen, str(error)[-500:], flush=True)
                if p.ui and "-v" in sys.argv:
                    print(re.sub(r"\x1b\][^\x07]*\x07| +|─+", " ", p.ui.text)[-1500:])
                    for log in (Path(env["REGENT_HOME"]) / "logs").glob("*"):
                        print(log.name, log.read_text(errors="replace")[-800:])
            finally:
                p.close()
    return failed


if __name__ == "__main__":
    words = sys.argv[1:]
    failures = [name for h in ("claude", "pi") if h in words or not {"claude", "pi"} & set(words)
                for name in check(h, [w for w in words if w not in ("claude", "pi", "-v")])]
    sys.exit(1 if failures else 0)
