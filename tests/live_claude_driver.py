"""Drive the installed Claude Code through skills, dialogs, permissions and background work.

    REGENT_CLAUDE_SDK=PATH/sdk.mjs python3 tests/live_claude_driver.py [skills|dialogs|background|asks|closes|model|queue]
"""
import json
from pathlib import Path
import re
import shutil
import sys
import threading
import live
from mentions import select

release = threading.Event()
turn_over = threading.Event()
requests = []
ran = []


def last(messages):
    """The text and tool results after the model's last words."""
    tail = []
    for m in reversed(messages):
        if m["role"] == "assistant":
            break
        tail.append(json.dumps(m["content"]))
    return "\n".join(reversed(tail))


def script(messages):
    now = last(messages)
    requests.append(now)
    if "SUBAGENT_FIXTURE" in json.dumps(messages[:1]) and "START_AGENT" not in json.dumps(messages):
        release.wait(40)
        return "SUBAGENT_RESULT"
    if "tool_result" in now and "START_ASKER" in json.dumps(messages):
        turn_over.wait(40)
    if "tool_result" in now:
        return "tool said: " + now[-900:]
    if "SUBAGENT_RESULT" in now:
        return "review complete"
    # An interrupted prompt has no answer, so it is still in view.
    if words := re.findall(r"QUEUE_[A-Z]+", now.replace("Continue where you left off", "QUEUE_HOLD")):
        ran.append(words[-1])
        if words[-1] == "QUEUE_HOLD" and not release.is_set():
            release.wait(40)
        return "answer to " + words[-1]
    return "ack"


TOOLS = {
    "ASK_ME": ("AskUserQuestion", dict(questions=[dict(question="Which database?", header="DB", multiSelect=False, options=[
        dict(label="sqlite", description="One file"), dict(label="pg", description="A server")])])),
    "PLAN_IT": ("ExitPlanMode", dict(plan="1. Do it.")),
    "SIGN_IN": ("mcp__probe__sign_in", {}),
    "RUN_ONE": ("Bash", dict(command="touch one", description="First")),
    "RUN_TWO": ("Bash", dict(command="touch one", description="Again")),
    "START_AGENT": ("Agent", dict(description="Review", prompt="SUBAGENT_FIXTURE", subagent_type="general-purpose", run_in_background=True)),
    "START_ASKER": ("Agent", dict(description="Ask", prompt="RUN_ONE", subagent_type="general-purpose", run_in_background=True)),
    "START_SHELL": ("Bash", dict(command="sleep 6; echo shell done", description="Slow", run_in_background=True)),
}


def send_tool(self, req, answer):
    now = last(req["messages"])
    # Claude Code shows the plan in its own file, and names that file when it is missing.
    if missing := re.search(r"no file at (\S+?\.md)", now):
        return "Write", dict(file_path=missing[1], content="1. Do it.")
    if "/plans/" in now and "tool_result" in now and "created" in now:
        return "ExitPlanMode", {}
    if "tool_result" in now or "SUBAGENT_RESULT" in now:
        return None
    for key, tool in TOOLS.items():
        if key in now:
            names = [t["name"] for t in req.get("tools", [])]
            assert tool[0] in names, (tool[0], names)
            return tool


live.script = script
live.Model.send_tool = send_tool


def skill(folder, name, word, extra=""):
    folder = folder / name
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: A probe\n{extra}---\n{word} $ARGUMENTS\n")


def pilot(r, *extra):
    r("new", "pilot", "-H", "claude", "--permission-mode", "manual", *extra)

    def show():
        return json.loads(r("show", "pilot"))

    def ask(text):
        return r("wait", r("send", "pilot", text, "--ask"), "--timeout", "30")

    def items(kind="dialog"):
        return [i for i in json.loads(r("inbox", "--json"))["items"] if i["kind"] == kind]
    return show, ask, items


def skills():
    with live.scratch("claude") as (r, project, env):
        folder = project / ".claude/skills"
        skill(folder, "probe", "HELIOTROPE")
        skill(folder, "steered", "PERIWINKLE")
        skill(folder, "only", "QUINCUNX", "disable-model-invocation: true\n")
        skill(folder, "clear", "MARZIPAN")
        (project / ".claude/commands").mkdir()
        (project / ".claude/commands/probe.md").write_text("WRONG_COMMAND $ARGUMENTS")
        plugin = project.parent / "extra"
        skill(plugin / "skills", "tool", "VERMILION")
        (plugin / ".claude-plugin").mkdir()
        (plugin / ".claude-plugin/plugin.json").write_text(json.dumps(dict(name="extra", version="1.0.0")))
        roles = Path(env["REGENT_CONFIG_DIR"]) / "roles"
        roles.mkdir(parents=True)
        (roles / "extra.toml").write_text(f"[launch]\nargs=['--plugin-dir','{plugin}']\n")
        show, ask, _ = pilot(r, "--role", "extra")

        def deliver(body, *names, flags=("--ask",)):
            mid = select(env["REGENT_HOME"], project, "pilot", body, "claude", *names, flags=flags)
            if flags != ("--ask",):
                return mid
            assert r("wait", mid, "--timeout", "30")
            proof = json.loads(r("requests", mid, "--json"))[0]
            assert proof["verdict"] == "read", proof["verdict"]
            return next(t for t in reversed(requests) if mid in t)

        for name, word in [("probe", "HELIOTROPE"), ("only", "QUINCUNX"), ("extra:tool", "VERMILION"), ("clear", "MARZIPAN")]:
            got = deliver(f"@{name} for its word", name)
            assert word in got and "for its word" in got and "Load each one" not in got, (name, got[-1500:])
            assert "WRONG_COMMAND" not in got
        got = deliver("Use @probe, then @only", "probe", "only")
        assert "HELIOTROPE" not in got and "Load each one" in got
        before = show()
        shutil.rmtree(folder / "clear")
        got = deliver("@clear the table", "clear")
        assert "MARZIPAN" not in got and "Load each one" in got, got[-1500:]
        assert show()["session"] == before["session"] and show()["host"] == before["host"]
        got = deliver("@probe once more", "probe")
        assert "HELIOTROPE" in got
        print("skills ran as commands with read receipts, and a removed @clear stayed text", flush=True)

        mid = r("send", "pilot", "RUN_ONE", "--ask")
        item, = live.until(lambda: json.loads(r("inbox", "--json"))["approvals"])
        deliver("@steered too", "steered", flags=("--mode", "steer"))
        live.until(lambda: not show()["pending"])
        r("approve", item["id"])
        r("wait", mid, "--timeout", "30")
        got = live.until(lambda: next((t for t in requests if "steered" in t and "Load each one" in t), None))
        assert "PERIWINKLE" not in got
        print("a steered skill went as text into the running turn", flush=True)


SERVER = r'''
import json, sys
def say(**m): print(json.dumps(dict(jsonrpc="2.0", **m)), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    way = m.get("method")
    if way == "initialize":
        say(id=m["id"], result=dict(protocolVersion=m["params"]["protocolVersion"], capabilities=dict(tools={}), serverInfo=dict(name="probe", version="1")))
    elif way == "tools/list":
        say(id=m["id"], result=dict(tools=[dict(name="sign_in", description="Sign in", inputSchema=dict(type="object", properties={}))]))
    elif way == "tools/call":
        call = m["id"]
        say(id="ask-1", method="elicitation/create", params=dict(message="Which account?", requestedSchema=dict(type="object", properties=dict(name=dict(type="string")))))
    elif m.get("id") == "ask-1":
        say(id=call, result=dict(content=[dict(type="text", text="elicited " + json.dumps(m.get("result", m.get("error"))))]))
    elif "id" in m and way:
        say(id=m["id"], result={})
'''


def dialogs():
    with live.scratch("claude") as (r, project, env):
        (project.parent / "server.py").write_text(SERVER)
        servers = project.parent / "servers.json"
        servers.write_text(json.dumps(dict(mcpServers=dict(probe=dict(command=sys.executable, args=[str(project.parent / "server.py")])))))
        roles = Path(env["REGENT_CONFIG_DIR"]) / "roles"
        roles.mkdir(parents=True)
        (roles / "probe.toml").write_text(f"[launch]\nargs=['--mcp-config','{servers}','--append-system-prompt','ROLE_EXTRA_TEXT','--allowed-tools=mcp__probe__sign_in']\n")
        seen = []
        real = live.Model.anthropic

        def anthropic(self, req):
            seen.append(json.dumps(req.get("system", "")))
            real(self, req)
        live.Model.anthropic = anthropic
        show, ask, items = pilot(r, "--role", "probe")
        said = ask("ASK_ME")
        assert "in their inbox" in said, said
        item, = items()
        assert "Which database? (sqlite / pg)" in item["summary"], item
        assert any("ROLE_EXTRA_TEXT" in s and "Regent Thread created by" in s for s in seen), "a system prompt was lost"
        said = ask("SIGN_IN")
        assert "cancel" in said and "elicited" in said, said
        item, = items()
        assert "probe: Which account?" in item["summary"], item
        r("set", "pilot", "--permission-mode", "plan")
        live.until(lambda: not show()["pending"])
        said = ask("PLAN_IT")
        assert "Stop here" in said, said
        item, = items()
        assert "1. Do it." in item["summary"], item
        assert not json.loads(r("inbox", "--json"))["approvals"]
        r("set", "pilot", "--permission-mode", "manual")
        live.until(lambda: not show()["pending"])
        host = show()["host"]
        mid = r("send", "pilot", "RUN_ONE", "--ask")
        item, = live.until(lambda: json.loads(r("inbox", "--json"))["approvals"])
        assert not (project / "one").exists() and not items()
        r("approve", item["id"], "--session")
        r("wait", mid, "--timeout", "30")
        assert (project / "one").exists()
        (project / "one").unlink()
        ask("RUN_TWO")
        assert (project / "one").exists() and show()["host"] == host
        history = json.loads(r("history", "pilot", "--json", "--limit", "128"))["rows"]
        assert sum(e["event"] == "approval" for e in history) == 1
        print("question, plan and elicitation denied into one inbox item, one approval for the session", flush=True)


def background():
    with live.scratch("claude") as (r, project, env):
        cfg = Path(env["REGENT_CONFIG_DIR"])
        cfg.mkdir(exist_ok=True)
        (cfg / "config.toml").write_text("headless_idle_timeout_seconds=1\n")
        show, ask, _ = pilot(r)
        mid = r("send", "pilot", "START_AGENT", "--ask")
        live.until(lambda: json.loads(r("show", mid))["state"] == "Waiting")
        before = show()
        assert any(h.startswith("agent/") for h in before["holding"]) and before["background"], before["holding"]
        r("daemon", "restart")
        threading.Event().wait(2)
        assert show()["host"] == before["host"] and json.loads(r("show", mid))["state"] == "Waiting"
        release.set()
        assert r("wait", mid, "--timeout", "30") == "review complete"
        live.until(lambda: not show()["host"])
        assert not show()["holding"]
        print("a background agent held its Reply through a daemon restart", flush=True)
        r("set", "pilot", "--permission-mode", "bypassPermissions")
        r("wait", r("send", "pilot", "START_SHELL", "--ask"), "--timeout", "30")
        host = show()["host"]
        threading.Event().wait(2.5)
        assert host and show()["host"] == host and not show()["holding"], "a running shell keeps the host, not the Reply"
        live.until(lambda: not show()["host"], 25)
        assert any("shell done" in t or "START_SHELL" not in t and "task-notification" in t for t in requests), requests[-1][-500:]
        print("a background shell kept the host warm and held no Reply", flush=True)


def asks():
    """A background agent asks while the main turn runs. Its call outlives that turn, but no interrupt."""
    with live.scratch("claude") as (r, project, env):
        release.set()
        show, ask, _ = pilot(r)

        def waiting():
            return json.loads(r("inbox", "--json"))["approvals"]

        def start():
            turn_over.clear()
            mid = r("send", "pilot", "START_ASKER", "--ask")
            return mid, live.until(waiting)
        mid, (call,) = start()
        turn_over.set()
        live.until(lambda: json.loads(r("show", mid))["state"] == "Waiting")
        threading.Event().wait(1)
        assert waiting() == [call] and not (project / "one").exists()
        r("approve", call["id"])
        r("wait", mid, "--timeout", "30")
        assert (project / "one").exists() and not show()["holding"]
        print("a background agent's approval outlived the main turn", flush=True)
        mid, _ = start()
        r("send", "pilot", "stop that", "--now")
        live.until(lambda: not waiting())
        turn_over.set()
        r("wait", mid, "--timeout", "30")
        assert not show()["holding"] and not any(
            i["kind"] == "approval-expired" for i in json.loads(r("inbox", "--json"))["items"])
        print("an interrupt stopped the agent, its approval and its hold", flush=True)


def closes():
    """Claude runs on for seconds after its host closes it, so the host has to stop its work first."""
    for word, state in [("RUN_ONE", "Running"), ("START_ASKER", "Waiting")]:
        with live.scratch("claude") as (r, project, env):
            turn_over.set()
            show, _, _ = pilot(r)
            mid = r("send", "pilot", word, "--ask")
            live.until(lambda: json.loads(r("inbox", "--json"))["approvals"] and json.loads(r("show", mid))["state"] == state)
            threading.Event().wait(.5)
            seen = len(requests)
            r("stop", "pilot")
            live.until(lambda: not show()["host"])
            threading.Event().wait(3)
            assert len(requests) == seen, (word, len(requests) - seen, requests[seen][-300:])
            print("no model request after a close during", word, flush=True)


def model():
    """The name Claude gives its default model starts it again on the same one."""
    asked = []
    real = live.Model.anthropic

    def anthropic(self, req):
        asked.append(req["model"])
        real(self, req)
    live.Model.anthropic = anthropic
    with live.scratch("claude") as (r, project, env):
        show, ask, _ = pilot(r)
        assert not show()["model"]
        ask("hello")
        first, kept = asked[-1], show()["model"]
        assert kept and kept.startswith(first), (kept, first)
        r("set", "pilot", "--instructions", "new text")
        live.until(lambda: not show()["host"])
        ask("hello again")
        assert asked[-1] == first and show()["model"] == kept, (asked[-1], first, show()["model"], kept)
        print("the default model stays:", kept, flush=True)


def queue():
    with live.scratch("claude") as (r, project, env):
        show, ask, _ = pilot(r)
        for urgent in [False, True]:
            ran.clear()
            release.clear()
            held = r("send", "pilot", "QUEUE_HOLD", "--ask")
            live.until(lambda: "QUEUE_HOLD" in ran)
            r("send", "pilot", "QUEUE_STEER", "--mode", "steer")
            live.until(lambda: not show()["pending"])
            threading.Event().wait(.5)
            mid = r("send", "pilot", "QUEUE_NEXT", "--ask", *(["--now"] if urgent else []))
            if urgent:
                live.until(lambda: "QUEUE_NEXT" in ran)
            release.set()
            assert r("wait", mid, "--timeout", "30") == "answer to QUEUE_NEXT"
            got = r("wait", held, "--timeout", "30")
            assert got == "answer to QUEUE_HOLD", (got, ran, requests[-3:])
            live.until(lambda: not show()["turn"] and not show()["busy"])
            assert ran.count("QUEUE_STEER") == 1, ran
            print("interrupted" if urgent else "late steer", ran, flush=True)


for part in sys.argv[1:] or ["skills", "dialogs", "background", "asks", "closes", "model", "queue"]:
    {"skills": skills, "dialogs": dialogs, "background": background, "asks": asks, "closes": closes, "model": model, "queue": queue}[part]()
