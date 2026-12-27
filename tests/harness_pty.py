"""Drive only the test's own attach client and its disposable terminal."""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess
import sys
import termios
import time


class NativeUI:
    def __init__(self, regent, project, env, r, harness, *flags):
        self.r = r
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 130, 0, 0))
        controller = "import fcntl,os,sys,termios;fcntl.ioctl(0,termios.TIOCSCTTY,0);os.execv(sys.argv[1],sys.argv[1:])"
        self.child = subprocess.Popen([sys.executable, "-c", controller, str(regent), "attach", "pilot", "--here", *flags],
                                      stdin=slave, stdout=slave, stderr=slave, env=env, cwd=project,
                                      start_new_session=True)
        os.close(slave)
        self.text = ""

    def pump(self, timeout=.2):
        if select.select([self.master], [], [], timeout)[0]:
            try:
                data = os.read(self.master, 100000)
            except OSError:
                return
            if b"\x1b[6n" in data:
                os.write(self.master, b"\x1b[1;1R")
            self.text += re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", data.decode(errors="ignore")).replace("\r", "")
            self.text = self.text[-12000:]

    def wait(self, predicate, seconds=20):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.pump()
            if predicate():
                return
            if self.child.poll() is not None:
                break
        raise AssertionError("terminal did not reach expected state: " + repr(re.sub(" +", " ", self.text)[-1200:]))

    def write(self, data):
        os.write(self.master, data)
        self.text = ""

    def close(self):
        try:
            if self.child.poll() is None:
                self.r("detach", "pilot", "--force", check=False)
                self.wait(lambda: self.child.poll() is not None, seconds=10)
        finally:
            os.close(self.master)
            if self.child.poll() is None:
                self.child.terminate()
                self.child.wait(timeout=10)


def exercise(regent, harness, project, env, r, seen_notice):
    def leave_notice():
        r("new", "visitor", "-H", "none")
        r("create", "--name", "quiet-child", "--parent", "pilot", "-H", "none", actor="visitor")

    def pilot():
        return json.loads(r("show", "pilot"))
    before = pilot()["session"]
    prepare(harness, project, env)
    start = pilot()
    ui = NativeUI(regent, project, env, r, harness)
    try:
        ui.wait(lambda: pilot()["attached"])
        if harness == "claude":
            ui.wait(lambda: "OMEGA" in ui.text)
            mid = r("send", "pilot", "PARITY_ALPHA", "--ask")
            ui.wait(lambda: json.loads(r("show", mid))["state"] == "Done", seconds=10)
            assert r("wait", mid, "--timeout", "3") == "ack ALPHA"
            time.sleep(.8)
            leave_notice()
            ui.write(b"PARITY_URGENT")
            time.sleep(.2)
            ui.write(b"\r")
            ui.wait(lambda: pilot()["user_at"] and pilot()["waiter"] and not pilot()["busy"])
        else:
            ui.wait(lambda: "OMEGA" in ui.text or ("pi" in ui.text and harness == "pi"), seconds=12)
            finish = time.monotonic() + 1.2
            while time.monotonic() < finish:
                ui.pump()
            if harness == "pi":
                leave_notice()
            for byte in b"PARITY_URGENT":
                os.write(ui.master, bytes([byte]))
                time.sleep(.06)
            finish = time.monotonic() + .9
            while time.monotonic() < finish:
                ui.pump()
            ui.write(b"\r")
            finish = time.monotonic() + 1.2
            while time.monotonic() < finish:
                ui.pump()
            if not pilot()["user_at"]:
                os.write(ui.master, b"\r")
            ui.wait(lambda: pilot()["user_at"] > start["user_at"] and not pilot()["busy"], seconds=10)
        if harness in ("pi", "claude"):
            seen_notice()
            assert next(m for m in pilot()["messages"] if m["category"] == "notice")["state"] == "Done"
        r("daemon", "restart")
        mid = r("send", "pilot", "PARITY_ALPHA", "--ask")
        ui.wait(lambda: json.loads(r("show", mid))["state"] in ("Done", "Failed"))
        assert r("wait", mid, "--timeout", "3") == "ack ALPHA"
    except Exception:
        print({k: v for k, v in pilot().items() if k in ("begun", "busy", "waiter", "user_at", "turn", "idle_wake", "attached")})
        raise
    finally:
        ui.close()
    assert before == pilot()["session"] and not pilot()["attached"]
    if harness in ("codex", "opencode"):
        assert start["host"] == pilot()["host"] and start["pid"] == pilot()["pid"]
    assert r("send", "pilot", "PARITY_OMEGA", "--wait") == "ack OMEGA"
    print(harness, "attached delivery and headless resume", flush=True)


def prepare(harness, project, env):
    if harness == "claude":
        config = Path(env["CLAUDE_CONFIG_DIR"]) / ".claude.json"
        prefs = json.loads(config.read_text()) if config.exists() else {}
        prefs.update(hasCompletedOnboarding=True, theme="dark", lastOnboardingVersion="2.1.356",
                     customApiKeyResponses={"approved": ["scratch-only"]},
                     projects={str(project): dict(hasTrustDialogAccepted=True)})
        config.write_text(json.dumps(prefs))


def type_first(regent, harness, project, env, r):
    prepare(harness, project, env)
    ui = NativeUI(regent, project, env, r, harness)

    def state():
        return json.loads(r("show", "pilot"))

    try:
        ui.wait(lambda: state()["attached"])
        ui.wait(lambda: len(ui.text) > 40)
        deadline = time.monotonic() + 1.8
        while time.monotonic() < deadline:
            ui.pump()
        if ui.child.poll() is not None:
            raise AssertionError((ui.child.returncode, ui.text[-1000:], state()["trouble"]))
        for byte in b"PARITY_URGENT":
            os.write(ui.master, bytes([byte]))
            time.sleep(.06)
        deadline = time.monotonic() + .8
        while time.monotonic() < deadline:
            ui.pump()
        os.write(ui.master, b"\r")
        ui.wait(lambda: state()["user_at"] and not state()["busy"] and r.provider.roles, seconds=15)
        assert r.provider.roles[0] == 1, (harness, r.provider.roles)
    finally:
        ui.close()

def band(project, env, r):
    """Press the same Button a click would, on a private Rex foreground server."""
    prepare("claude", project, env)
    assert Path(env["REGENT_REX"]).parent.name.startswith("regent-rex-")
    command = [env["REGENT_REX"], "-S", env["REX_SERVER"], "--autostart=false"]
    screen = ""

    def show(name):
        return json.loads(r("show", name))

    def rex(verb, *args):
        return subprocess.check_output([*command, verb, "-s", block, "-b", block, *args], env=env,
                                       cwd=project, text=True, timeout=5)

    def wait(fn, seconds=15):
        nonlocal screen
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            screen = rex("capture", "--trim")
            if fn():
                return
            time.sleep(.2)
        raise AssertionError(screen[-1800:])

    r("attach", "pilot", "--idle-wake", "hook", "--no-focus")
    try:
        block = show("pilot")["block"]
        assert block.startswith("block:")
        wait(lambda: show("pilot")["waiter"])
        r("new", "scout", "--parent", "pilot")
        wait(lambda: "scout claude" in screen)
        r("daemon", "restart")
        r("new", "second", "--parent", "pilot")
        wait(lambda: "second claude" in screen)
        assert screen.index("scout claude") < screen.index("second claude")
        rex("send-key", "ctrl+x", "tab")
        time.sleep(.25)
        rex("send-key", "enter")
        wait(lambda: show("scout")["attached"] and "● scout" in screen and "attached" in screen)
        assert show("scout")["block"] != block
        # Claude asked for the mouse, so this is what a terminal sends for a click. While a
        # row holds the keyboard, Claude 2.1.357 spends the first click elsewhere on the focus.
        rex("send-key", "escape")
        time.sleep(.25)
        rows = rex("capture").splitlines()
        y = next(i for i, line in enumerate(rows) if "second claude" in line)
        for action in "Mm":
            rex("send", f"\x1b[<0;{rows[y].index('second') + 2};{y + 1}{action}")
        wait(lambda: show("second")["attached"] and "● second" in screen)
        assert show("second")["block"] not in (block, show("scout")["block"])
        r("detach", "second", "--force")
        wait(lambda: not show("second")["attached"])
        r("archive", "second")
        wait(lambda: "second claude" not in screen)
        print("claude child band, live update, restart, row press, click, attached markers and archive", flush=True)
    finally:
        for name in ["scout", "second", "pilot"]:
            r("detach", name, "--force", check=False)
