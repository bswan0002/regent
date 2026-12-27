"""The Claude plugin in the real client: live_plugin.py [tools|attach|nested|wakeup|declined]...

Same isolation as live.py, whose scripted loopback model answers every request.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

import harness_pty
import live
from live import REGENT, ROOT, scratch


def pilot(r):
    return json.loads(r("show", "pilot"))


def guard(project, env, claude=None):
    """Refuse to start a Claude unless its profile is scratch and it is the one meant."""
    root = project.parent.resolve()
    assert root.parent == Path("/private/tmp") and root.name.startswith("rgt-"), root
    for key in ("HOME", "CLAUDE_CONFIG_DIR", "REGENT_HOME", "REGENT_CONFIG_DIR", "XDG_CACHE_HOME"):
        assert root in (Path(env[key]).resolve() / "x").parents, (key, env.get(key))
    assert env["ANTHROPIC_BASE_URL"].startswith("http://127.0.0.1:"), "not the loopback model"
    # Regent takes PATH from the login shell, so ask that shell and not this process.
    shell = env.get("SHELL", "/bin/zsh")
    found = subprocess.check_output([shell, "-ilc", "command -v claude"], env=env, cwd=project, text=True, timeout=10).split()[-1]
    assert Path(found) == Path(claude or shutil.which("claude")), found


def attached(r, project, env, *flags, claude=None):
    guard(project, env, claude)
    harness_pty.prepare("claude", project, env)
    return harness_pty.NativeUI(REGENT, project, env, r, "claude", *flags)


def tools():
    """Claude lists Regent's tools at once, with its own tool search left on."""
    def script(messages):
        return "ack"
    live.script = script
    seen = []
    send_tool = live.Model.send_tool

    def record(self, req, answer):
        seen.append([t.get("name", "") for t in req.get("tools", []) if not t.get("defer_loading")])
        return send_tool(self, req, answer)
    live.Model.send_tool = record
    with scratch("claude") as (r, project, env):
        guard(project, env)
        r("daemon", "stop")
        env["ENABLE_TOOL_SEARCH"] = "true"
        r("new", "pilot", "-H", "claude")
        assert r("send", "pilot", "hello", "--wait") == "ack"
    listed = max(([n for n in names if "regent_" in n] for names in seen), key=len)
    assert len(listed) == 11, seen
    assert any("ToolSearch" in names for names in seen), "tool search was off"
    print("claude lists eleven Regent tools beside its tool search", flush=True)


def attach():
    with scratch("claude") as (r, project, env):
        r("new", "pilot", "-H", "claude", "--permission-mode", "manual")
        assert r("send", "pilot", "PARITY_OMEGA", "--wait") == "ack OMEGA"

        def noticed():
            assert "PARENT_NOTICE" in live.trace, live.trace
        harness_pty.exercise(REGENT, "claude", project, env, r, noticed)


def scripted(answer):
    """Give each model request that has tools to answer(request, text): a call, or None for prose."""
    live.script = lambda messages: "ack"

    def send_tool(self, req, _):
        names = [t.get("name", "") for t in req.get("tools", [])]
        # Claude also asks for a title and the like, without its tools.
        call = answer(req, json.dumps(req["messages"])) if "Bash" in names else None
        return next((n, call[1]) for n in names if n.endswith(call[0])) if call else None
    live.Model.send_tool = send_tool


def type_line(ui, text):
    ui.wait(lambda: "auto mode" in ui.text or "shortcuts" in ui.text or "manual" in ui.text)
    until_idle = time.monotonic() + 1
    while time.monotonic() < until_idle:
        ui.pump()
    for byte in text.encode():
        os.write(ui.master, bytes([byte]))
        time.sleep(.02)
    ui.pump(.4)
    ui.write(b"\r")


def nested():
    """A claude that the attached agent starts has the launch, but cannot act for it."""
    done, results = set(), {}

    def answer(req, text):
        who = "inner" if "NESTED_PROMPT" in text and "OUTER_PROMPT" not in text else "outer"
        if "OUTER_PROMPT" not in text and who == "outer":
            return None
        last = json.dumps(req["messages"][-1:])
        if "tool_result" in last and who + "/send" in done and who not in results:
            results[who] = last
        if who == "outer" and "shell" not in done:
            done.add("shell")
            inner = f'"{shutil.which("claude")}" -p --plugin-dir "{ROOT}/plugins/regent" NESTED_PROMPT </dev/null'
            return "Bash", dict(command=inner, description="Start a nested claude")
        if who + "/send" not in done:
            done.add(who + "/send")
            return "regent_send", dict(to="human", body="FROM_" + who.upper())
        return None

    scripted(answer)
    with scratch("claude") as (r, project, env):
        settings = project / ".claude/settings.json"
        settings.parent.mkdir()
        settings.write_text(json.dumps(dict(permissions=dict(allow=["Bash", "mcp__plugin_regent_regent"]))))
        r("new", "pilot", "-H", "claude", "--permission-mode", "manual")
        ui = attached(r, project, env)
        try:
            type_line(ui, "OUTER_PROMPT")
            ui.wait(lambda: "outer" in results and not pilot(r)["busy"], seconds=45)
            notes = [m["body"] for m in json.loads(r("inbox", "--json"))["messages"]]
            assert "inner" in results and "wrong harness session" in results["inner"], results
            assert "FROM_OUTER" in notes and "FROM_INNER" not in notes, notes
            assert pilot(r)["attached"]
        finally:
            ui.close()
    print("claude nested in the attached agent's shell was refused; the agent itself was not", flush=True)


def wakeup():
    """A wakeup's prompt reads as typed. The transcript names it once the turn ends."""
    done = []

    def answer(req, text):
        if "WAKE_ME" in text and not done:
            done.append(1)
            return "ScheduleWakeup", dict(delaySeconds=60, prompt="WOKEN_PROMPT", reason="fixture")
        return None

    scripted(answer)
    with scratch("claude") as (r, project, env):
        r("new", "pilot", "-H", "claude", "--permission-mode", "manual")
        ui = attached(r, project, env)

        def turns():
            rows = json.loads(r("history", "pilot", "--json", "--limit", "128"))["rows"]
            return [e["source"] for e in rows if e["event"] == "turn" and e["status"] == "done"]
        try:
            type_line(ui, "/loop WAKE_ME")
            ui.wait(lambda: len(turns()) == 1, seconds=20)
            assert done, "Claude never saw the wakeup tool"
            ui.wait(lambda: len(turns()) == 2, seconds=140)
            path = Path(pilot(r)["transcript"])
            rows = [json.loads(line) for line in path.read_text().splitlines()]
            print("transcript origins", [e["turnOrigin"] for e in rows if e.get("turnOrigin")], "Regent", turns(), flush=True)
            assert sorted(turns()) == ["harness", "human"], turns()
        finally:
            ui.close()


def declined():
    """Claude turns the channel down on its screen alone. The message must still arrive, once."""
    prompts = []

    def answer(req, text):
        if "PARITY_DECLINED" in text:
            prompts.append(text)
        return None

    scripted(answer)
    with scratch("claude") as (r, project, env):
        folder = project.parent / "bin"
        folder.mkdir()
        # A scratch profile has no approved marketplace. The development flag asks for the
        # same channel, and Claude's own feature gate answers.
        fake = folder / "claude"
        fake.write_text(f"""#!/bin/bash
args=()
while [ $# -gt 0 ]; do
  if [ "$1" = --channels ]; then
    args+=(--plugin-dir "{ROOT}/plugins/regent" --dangerously-load-development-channels plugin:regent@inline)
    args+=(--debug-file "{project.parent}/debug"); shift 2
  else args+=("$1"); shift; fi
done
exec "{shutil.which("claude")}" "${{args[@]}}"
""")
        fake.chmod(0o755)
        r("daemon", "stop")
        env["PATH"] = f"{folder}:{env['PATH']}"
        r("new", "pilot", "-H", "claude", "--permission-mode", "manual")
        ui = attached(r, project, env, "--idle-wake", "channel", claude=fake)
        try:
            ui.wait(lambda: "not currently available" in ui.text)
            assert pilot(r)["idle_wake"] == "channel"
            sent = r("send", "pilot", "PARITY_DECLINED", "--ask")
            began = time.monotonic()
            ui.wait(lambda: json.loads(r("show", sent))["state"] == "Done", seconds=40)
            took = time.monotonic() - began
            assert pilot(r)["idle_wake"] == "hook"
            second = r("send", "pilot", "PARITY_DECLINED again", "--ask")
            ui.wait(lambda: json.loads(r("show", second))["state"] == "Done", seconds=15)
            rows = Path(pilot(r)["transcript"]).read_text()
            shown = [x for x in map(json.loads, rows.splitlines()) if x.get("type") == "user" and "PARITY_DECLINED" in json.dumps(x)]
            assert len(shown) == 2, len(shown)
            log = (project.parent / "debug").read_text()
            why = [x for x in log.splitlines() if "Channel notifications skipped" in x]
            assert why, "Claude took the channel, so this proved nothing"
            print(f"claude declined its channel ({why[0].split('skipped:')[1].strip()}); the message came by hook after {took:.0f}s", flush=True)
        finally:
            ui.close()


if __name__ == "__main__":
    for name in sys.argv[1:] or ["tools", "attach", "nested", "wakeup", "declined"]:
        globals()[name]()
