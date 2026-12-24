"""The Claude plugin in the real client: live_plugin.py [tools|attach|nested|wakeup|channel]...

Same isolation as live.py, whose scripted loopback model answers every request.
"""
import json
import os
from pathlib import Path
import shutil
import sys
import time

import harness_pty
import live
from live import REGENT, ROOT, scratch, until


def pilot(r):
    return json.loads(r("show", "pilot"))


def message(r, mid):
    return json.loads(r("show", mid))


def attached(r, project, env, *flags):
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


if __name__ == "__main__":
    for name in sys.argv[1:] or ["tools", "attach"]:
        globals()[name]()
