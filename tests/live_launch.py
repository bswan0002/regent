"""What a real harness is launched with, and what it is told after it really compacts.

    python3 tests/live_launch.py [claude] [pi] [codex] [opencode]

A shim first on the role's PATH records each launch and becomes the real harness. The provider
reports a nearly full context once, so the harness compacts by itself. Needs what live.py needs.
"""
import json
from pathlib import Path
import re
import shutil
import sys
import time

import harness_pty
import live

requests = []
full = False
ARGS = {
    "claude": ["--append-system-prompt", "ROLE_ARG_FIXTURE"],
    "pi": ["--append-system-prompt", "ROLE_ARG_FIXTURE"],
    "codex": ["-c", "model_verbosity=\"low\""],
    "opencode": ["--log-level", "debug"],
}
MODEL = {"pi": ["-m", "loop/claude-sonnet-4-6"], "opencode": ["-m", "loop/fixture"]}


# A foreground or background colour, and not a cursor move.
COLOUR = re.compile(rb"\x1b\[(?:[\d;:]*;)?(?:[34][0-8]|9[0-7])(?:[;:][\d;:]*)?m")
SUMMARY = "\n".join(f"{h}\n- (none)" for h in ("## Objective", "## Requirements", "## Decisions", "## Work State\n### Completed",
                                               "### Active", "### Blocked", "## Next Move", "## Relevant Files",
                                               "## Important Context"))


def script(messages, answer=live.script):
    # OpenCode refuses a summary that does not follow its template.
    return SUMMARY if "MUST use this format for your response" in json.dumps(messages[-2:]) else answer(messages)


class Model(live.Model):
    """The same provider. It keeps what it was sent, and can say that the context is nearly full."""
    def keep(self, req):
        global full
        requests.append(json.dumps(req))
        self.big = full and "PARITY_ALPHA" in requests[-1] and "Regent Thread created by" in requests[-1]
        if self.big:
            full = False

    def handle(self):
        real = self.wfile
        write = real.write

        def sized(data):
            if getattr(self, "big", False):
                data = re.sub(rb'"(input_tokens|prompt_tokens|total_tokens)": \d+', rb'"\1": 999000', data)
            return write(data)
        real.write = sized
        super().handle()

    def anthropic(self, req):
        self.keep(req)
        super().anthropic(req)

    def codex_response(self, req):
        self.keep(req)
        super().codex_response(req)

    def completions(self, req):
        self.keep(req)
        super().completions(req)


class Screen(harness_pty.NativeUI):
    """Keeps the colours that NativeUI drops."""
    raw = b""

    def pump(self, timeout=.2):
        read = harness_pty.os.read

        def tee(fd, size):
            data = read(fd, size)
            self.raw += data
            return data
        harness_pty.os.read = tee
        try:
            super().pump(timeout)
        finally:
            harness_pty.os.read = read

    def settle(self, seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            self.pump()

    def type(self, text):
        for byte in text.encode():
            harness_pty.os.write(self.master, bytes([byte]))
            self.settle(.04)
        self.settle(.8)
        harness_pty.os.write(self.master, b"\r")


def check(harness):
    global full
    full = False
    requests.clear()
    with live.scratch(harness) as (r, project, env):
        real = shutil.which(harness, path=env["PATH"])
        root = Path(env["HOME"])
        shim, record = root / "shim", root / "launches"
        shim.mkdir()
        (shim / harness).write_text(
            "#!/bin/sh\n"
            f"printf '%s\\t' \"${{REGENT_ATTACHED:-headless}}\" \"$PWD\" \"${{PATH%%:*}}\" \"${{NO_COLOR-unset}}\" \"$EXAMPLE\" \"$*\" | tr '\\n' ' ' >> {record}\n"
            f"echo >> {record}\n"
            # The first launch asks for something, as an agent's own shell would, so a Request is open below.
            f"[ -e {root}/asked ] || {{ : > {root}/asked; echo '{{\"question\":\"OUTSTANDING_FIXTURE\"}}' | \"$REGENT_CLI\" _tool regent_ask >&2; }}\n"
            f"exec '{real}' \"$@\"\n")
        (shim / harness).chmod(0o700)
        roles = Path(env["REGENT_CONFIG_DIR"]) / "roles"
        roles.mkdir(parents=True)

        def role(text, value, more=""):
            (roles / "crew.toml").write_text(f"instructions = '{text}'\n[launch]\nargs = {json.dumps(ARGS[harness])}\n"
                                             f"[launch.env]\nPATH = '{shim}'\nEXAMPLE = '{value}'\n{more}")

        if harness == "pi":  # Otherwise it keeps a history this short as it is, and asks the terminal for a theme.
            (root / "pi/settings.json").write_text('{"theme": "dark", "compaction": {"keepRecentTokens": 1}}')

        def launches(kind):
            rows = [line.split("\t") for line in record.read_text().splitlines()] if record.exists() else []
            return [row for row in rows if row[0] == kind]

        def show():
            return json.loads(r("show", "pilot"))

        def ask(key):
            got = r("wait", r("send", "pilot", "PARITY_" + key, "--ask"), "--timeout", "25", check=False)
            assert got == "ack " + key, (got, show()["trouble"])

        def turns(key):
            """The model requests of the turn on `key`, without a title or a summary of it."""
            return [q for q in requests if "PARITY_" + key in q and "Regent Thread created by" in q]

        role("ROLE_OLD_FIXTURE", "one")
        # An agent's shell turned colour off before it started the daemon. The TUI's terminal does not.
        env["NO_COLOR"] = "1"
        r("daemon", "status")
        del env["NO_COLOR"]
        r("new", "holder", "-H", "none")
        r("new", "pilot", "-H", harness, "--role", "crew", "--parent", "holder", *MODEL.get(harness, []))
        full = True
        served = r("send", "pilot", "PARITY_ALPHA", "--ask")
        live.until(lambda: json.loads(r("show", served))["state"] == "Waiting")
        assert not full
        kind, cwd, path, colour, example, args = launches("headless")[0][:6]
        assert (cwd, path, colour, example) == (str(project), str(shim), "1", "one"), launches("headless")
        if harness != "claude":  # The SDK sends Claude its system prompt later.
            assert " ".join(ARGS[harness]) in args, args
        first = turns("ALPHA")[0]
        assert first.count("ROLE_OLD_FIXTURE") == 1
        if harness in ("claude", "pi"):
            assert first.count("ROLE_ARG_FIXTURE") == 1
        print(harness, "headless launch: role PATH, env, arguments, cwd and instructions", flush=True)

        role("ROLE_NEW_FIXTURE", "two")
        # The compaction may come before this turn's prompt or after it. By the next one all have it.
        ask("OMEGA")
        ask("STEER")
        after = turns("STEER")[-1]
        events = [e["event"] for e in json.loads(r("history", "pilot", "--json", "--limit", "128"))["rows"]]
        assert "compaction" in events or "compact" in events, (events, len(requests))
        assert after.count("<regent-context>") == 1, (after.count("<regent-context>"), events)
        assert "OUTSTANDING_FIXTURE" in after and f"Serving {served}" in after, after[after.index("<regent-context>"):][:900]
        assert after.count("ROLE_NEW_FIXTURE") == 1, after.count("ROLE_NEW_FIXTURE")
        print(harness, "real compaction: current role and open Requests, once", flush=True)

        before = len(launches("headless"))
        harness_pty.prepare(harness, project, env)
        ui = Screen(live.REGENT, project, env, r, harness)
        try:
            ui.wait(lambda: show()["attached"])
            ui.settle(3)
            r("send", "pilot", "PARITY_URGENT", "--ask")
            ui.wait(lambda: turns("URGENT") and not show()["busy"])
            row = launches("1")[-1]
            assert row[1:5] == [str(project), str(shim), "unset", "two"], row
            assert COLOUR.search(ui.raw), ui.raw[-600:]
            if harness in ("claude", "pi"):
                assert ARGS[harness][1] in row[5], row
                assert "ROLE_ARG_FIXTURE" in turns("URGENT")[-1]
            else:
                assert ARGS[harness][1] not in row[5] and len(launches("headless")) == before, row
        finally:
            ui.close()
        print(harness, "attached launch: the same environment, with the terminal's colours", flush=True)

        role("ROLE_NEW_FIXTURE", "three", "NO_COLOR = '1'\n")
        ui = Screen(live.REGENT, project, env, r, harness)
        try:
            ui.wait(lambda: show()["attached"] and len(launches("1")) == 2)
            ui.settle(2)
            assert launches("1")[-1][3:5] == ["1", "three"], launches("1")
            # pi and OpenCode draw a theme of their own whatever it says.
            assert harness in ("pi", "opencode") or not COLOUR.search(ui.raw), COLOUR.findall(ui.raw)[:3]
        finally:
            ui.close()
        print(harness, "a role's NO_COLOR wins over the terminal's", flush=True)


if __name__ == "__main__":
    live.Model, live.script = Model, script
    for name in sys.argv[1:] or ["claude", "pi", "codex", "opencode"]:
        check(name)
