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
import termios
import time


class NativeUI:
    def __init__(self, regent, project, env, r):
        self.r = r
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 130, 0, 0))
        self.child = subprocess.Popen([str(regent), "attach", "pilot", "--here", "--idle-wake", "hook" if env.get("CLAUDE_CONFIG_DIR") else "channel"],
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
        raise AssertionError("terminal did not reach expected state: " + repr(self.text[-1100:]))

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


def exercise(regent, harness, project, env, r):
    def pilot():
        return json.loads(r("show", "pilot"))
    before = pilot()["session"]
    if harness == "claude":
        config = Path(env["CLAUDE_CONFIG_DIR"]) / ".claude.json"
        prefs = json.loads(config.read_text()) if config.exists() else {}
        prefs.update(hasCompletedOnboarding=True, theme="dark", lastOnboardingVersion="2.1.356",
                     customApiKeyResponses={"approved": ["scratch-only"]},
                     projects={str(project): dict(hasTrustDialogAccepted=True)})
        config.write_text(json.dumps(prefs))
    ui = NativeUI(regent, project, env, r)
    try:
        ui.wait(lambda: pilot()["attached"])
        if harness == "claude":
            ui.wait(lambda: "OMEGA" in ui.text)
            mid = r("send", "pilot", "PARITY_ALPHA", "--ask")
            ui.wait(lambda: json.loads(r("show", mid))["state"] == "Done", seconds=10)
            assert r("wait", mid, "--timeout", "3") == "ack ALPHA"
            time.sleep(.8)
            ui.write(b"PARITY_URGENT")
            time.sleep(.2)
            ui.write(b"\r")
            ui.wait(lambda: pilot()["user_at"] and pilot()["waiter"] and not pilot()["busy"])
        r("daemon", "restart")
        mid = r("send", "pilot", "PARITY_ALPHA", "--ask")
        ui.wait(lambda: json.loads(r("show", mid))["state"] in ("Done", "Failed"))
        assert r("wait", mid, "--timeout", "3") == "ack ALPHA"
    except Exception:
        print({k: v for k, v in pilot().items() if k in ("begun", "busy", "waiter", "user_at", "turn", "idle_wake")})
        raise
    finally:
        ui.close()
    assert before == pilot()["session"] and not pilot()["attached"]
    assert r("send", "pilot", "PARITY_OMEGA", "--wait") == "ack OMEGA"
    print(harness, "attached delivery and headless resume", flush=True)
