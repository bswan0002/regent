"""Real Codex on the scripted provider: skills, approvals, modes, background terminals, compaction and its own model.

    python3 tests/live_codex.py [skills] [approvals] [sandbox] [background] [compact] [model]
"""
import json
from pathlib import Path
import re
import socket
import sys
import threading
import time
import live
from live import scratch, until

seen = []
ran = []
commands = {}
results = {}
PATCH = "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: patched.txt\n+made\n*** End Patch\nEOF"
called = set()
gate = threading.Event()
held = threading.Event()


def script(messages):
    data = json.dumps(messages)
    seen.append(data)
    if "CONTEXT CHECKPOINT COMPACTION" in data[-6000:]:
        live.trace.append("COMPACT")
        return "SUMMARY_FIXTURE"
    keys = re.findall(r"DO_([A-Z]+)", data)
    key = keys[-1] if keys else "auxiliary"
    live.trace.append(key)
    if key == "HOLD":
        held.set()
        gate.wait(20)
    return "ack " + key


def send_tool(self, req, answer):
    key = answer.removeprefix("ack ")
    ran.append((key, req["model"]))
    names = [t.get("name") for t in req.get("tools", [])]
    if key in called:
        results.setdefault(key, json.dumps(req["input"][-1:]))
    if key not in commands or key in called or "exec_command" not in names:
        return None
    called.add(key)
    return "exec_command", dict(login=False, **commands[key])


live.script = script
live.Model.send_tool = send_tool


def wire(env, words, **extra):
    home = Path(env["REGENT_HOME"])
    locator = home / "endpoint"
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(9)
        stream.connect(locator.read_text() if locator.exists() else str(home / "api.sock"))
        stream.sendall(json.dumps(dict(words=words, cwd=str(home), pid=1000, **extra)).encode() + b"\n")
        answer = json.loads(stream.makefile("rb").readline())
    assert not answer["code"], answer
    return answer["output"]


def picking(env, text, paths={}, mode=None):
    """What Chat sends when its author picks each @name from the list."""
    marks = [dict(kind="skill", target=m[1], path=paths.get(m[1], ""), harness="codex",
                  start=len(text[:m.start()].encode()), end=len(text[:m.end()].encode()))
             for m in re.finditer(r"@(\w+)", text)]
    words = ["send", "pilot", *(["--mode", mode] if mode else ["--ask"]), "--", text]
    return wire(env, words, mentions=marks)


def skill(project, folder, name, word, implicit=True):
    path = project / ".agents/skills" / folder
    (path / "agents").mkdir(parents=True)
    (path / "SKILL.md").write_text(f"---\nname: {name}\ndescription: A probe\n---\nPut this code word in your reply: {word}\n")
    (path / "agents/openai.yaml").write_text(f"policy:\n  allow_implicit_invocation: {str(implicit).lower()}\n")
    return str(path / "SKILL.md")


def show(r):
    return json.loads(r("show", "pilot"))


def expect(r, mid, key):
    got = r("wait", mid, "--timeout", "30")
    assert got == "ack " + key, (key, got[:400])
    return next(s for s in reversed(seen) if "DO_" + key in s)


def skills(r, project, env):
    skill(project, "probe", "probe", "HELIOTROPE")
    skill(project, "another", "another", "QUINCUNX", implicit=False)
    skill(project, "one", "lint", "MARZIPAN")
    second = skill(project, "two", "lint", "PERIWINKLE")
    r("new", "pilot", "-H", "codex", "--permission-mode", "manual")
    data = expect(r, picking(env, "Use @probe, then @another. DO_MIXED"), "MIXED")
    assert "HELIOTROPE" in data and "QUINCUNX" in data and "Use $probe, then $another." in data
    assert "MARZIPAN" not in data
    data = expect(r, picking(env, "@lint this DO_CHOSEN", dict(lint=second)), "CHOSEN")
    assert "PERIWINKLE" in data and "MARZIPAN" not in data, data[-3000:]
    print("codex loaded two selected skills, one of them for users only, then the chosen one of two that share a name", flush=True)
    # A skill that has gone since it was picked, beside one that has not.
    added = skill(project, "late", "late", "VERMILION")
    data = expect(r, picking(env, "@late now DO_LATE"), "LATE")
    assert "VERMILION" in data
    Path(added).unlink()
    data = expect(r, picking(env, "@late and @probe DO_GONE"), "GONE")
    tail = data[data.rindex("DO_GONE") - 200:]
    assert "Load each one" in tail and "probe/SKILL.md" in tail and "$late" not in tail
    print("codex found a skill added since launch, and sent text once it was gone", flush=True)
    host = show(r)["host"]
    mid = r("send", "pilot", "DO_HOLD", "--ask")
    assert held.wait(15)
    picking(env, "@another too DO_STEERED", mode="steer")
    until(lambda: not show(r)["pending"])
    time.sleep(.3)
    gate.set()
    data = expect(r, mid, "STEERED")
    tail = data[data.rindex("DO_STEERED") - 200:]
    assert "Load each one" in tail and "another/SKILL.md" in tail and "<skill>" not in tail
    assert show(r)["host"] == host
    print("codex steered with the skill's file as text", flush=True)


def answer(r, key, decision, *flags):
    """Answers the one request that a command makes, and refuses any other."""
    mid = r("send", "pilot", "DO_" + key, "--ask")
    item, = until(lambda: show(r)["approvals"])
    print("codex asked", key, item["tool"], item["detail"][:300], flush=True)
    if live.unsandboxed(item):
        r("deny", item["id"])
        raise AssertionError(item)
    r(decision, item["id"], *flags)
    quiet(r, mid, key)
    return item


def quiet(r, mid, key):
    """Waits for a turn that must not ask, so that nothing runs again outside the sandbox."""
    def ended():
        now = show(r)
        for item in now["approvals"]:
            r("deny", item["id"])
        assert not now["approvals"], (key, now["approvals"])
        return not now["turn"] and not now["busy"]
    until(ended, seconds=30)
    expect(r, mid, key)


def approvals(r, project, env):
    """Needs no sandbox: nothing here runs that Codex would put in one."""
    commands.update(TOUCH=dict(cmd="touch denied.txt"), PATCH=dict(cmd=PATCH), BYPASS=dict(cmd="touch bypassed.txt"))
    r("new", "pilot", "-H", "codex", "--permission-mode", "manual")
    item = answer(r, "TOUCH", "deny")
    assert item["tool"] == "command" and "touch denied.txt" in json.loads(item["detail"])["command"]
    item = answer(r, "PATCH", "deny")
    assert item["tool"] == "fileChange" and json.loads(item["detail"])["files"][0].endswith("patched.txt"), item
    assert not (project / "denied.txt").exists() and not (project / "patched.txt").exists()
    kept = [e["status"] for e in json.loads(r("history", "pilot", "--json", "--limit", "128"))["rows"] if e["event"] == "approval"]
    assert kept == ["deny", "deny"], kept
    print("codex asked for a command and a patch, and obeyed both denials", flush=True)
    first = show(r)
    r("set", "pilot", "--permission-mode", "bypassPermissions")
    quiet(r, r("send", "pilot", "DO_BYPASS", "--ask"), "BYPASS")
    now = show(r)
    assert (project / "bypassed.txt").exists() and now["session"] == first["session"] and now["host"] != first["host"]
    print("codex ran without asking in the same session once permissions were bypassed", flush=True)


def sandbox(r, project, env):
    """What Codex runs in its own sandbox, and what that sandbox refuses."""
    live.codex_sandbox(project, env)
    with open(Path(env["CODEX_HOME"]) / "config.toml", "a") as config:
        # The scratch folder is in /tmp, where workspace-write may otherwise write.
        config.write("[sandbox_workspace_write]\nexclude_slash_tmp = true\nexclude_tmpdir_env_var = true\n")
    outside = project.parent / "outside"
    outside.mkdir()
    (outside / "ours.txt").touch()
    commands.update(TOUCH=dict(cmd="touch proof.txt"), AGAIN=dict(cmd="touch proof.txt"), PATCH=dict(cmd=PATCH),
                    PLAN=dict(cmd="touch planned.txt"), NEVER=dict(cmd=f"touch '{outside}/never.txt'"))
    r("new", "pilot", "-H", "codex", "--permission-mode", "manual")
    answer(r, "TOUCH", "approve", "--session")
    assert (project / "proof.txt").exists(), results["TOUCH"]
    (project / "proof.txt").unlink()
    quiet(r, r("send", "pilot", "DO_AGAIN", "--ask"), "AGAIN")
    assert (project / "proof.txt").exists(), results["AGAIN"]
    answer(r, "PATCH", "approve")
    assert (project / "patched.txt").read_text() == "made\n"
    print("codex ran an approved command and patch in its sandbox, and kept a session grant", flush=True)
    first = show(r)
    for mode, key, file in (("plan", "PLAN", project / "planned.txt"), ("dontAsk", "NEVER", outside / "never.txt")):
        r("set", "pilot", "--permission-mode", mode)
        quiet(r, r("send", "pilot", "DO_" + key, "--ask"), key)
        now = show(r)
        assert now["session"] == first["session"] and now["host"] != first["host"]
        # Ordinary permissions allow both files, so only the sandbox refuses them this way.
        assert "touch: " in results[key] and "Operation not permitted" in results[key] and "sandbox_apply" not in results[key], results[key]
        assert not file.exists(), mode
        first = now
    print("codex's sandbox refused a write in plan, and one outside the project in dontAsk, without asking", flush=True)


def background(r, project, env):
    config = Path(env["REGENT_CONFIG_DIR"])
    config.mkdir(exist_ok=True)
    (config / "config.toml").write_text("headless_idle_timeout_seconds=2\n")
    commands.update(SERVE=dict(cmd="echo $$ > serve.pid; exec sleep 120", yield_time_ms=1000))
    r("new", "pilot", "-H", "codex", "--permission-mode", "bypassPermissions")
    expect(r, r("send", "pilot", "DO_SERVE", "--ask"), "SERVE")
    until(lambda: show(r)["background"])
    host = show(r)["host"]
    time.sleep(4)
    assert show(r)["host"] == host
    print("codex kept its app-server past the idle time for a background terminal", flush=True)
    mid = r("send", "pilot", "DO_HOLD", "--ask")
    assert held.wait(15)
    r("cancel", mid)
    until(lambda: not show(r)["turn"])
    gate.set()
    until(lambda: not show(r)["background"], seconds=10)
    until(lambda: not show(r)["host"], seconds=10)
    print("codex ended it with the interruption, and then went idle", flush=True)


def compact(r, project, env):
    roles = Path(env["REGENT_CONFIG_DIR"]) / "roles"
    roles.mkdir(parents=True)
    (roles / "first.toml").write_text("instructions = 'ROLE_FIXTURE'\n")
    file = Path(env["CODEX_HOME"]) / "config.toml"
    file.write_text("model_auto_compact_token_limit = 100\n" + file.read_text())
    r("new", "pilot", "-H", "codex", "--role", "first")
    expect(r, r("send", "pilot", "DO_ALPHA", "--ask"), "ALPHA")
    session = show(r)["session"]
    (roles / "first.toml").write_text("instructions = 'CHANGED_FIXTURE'\n")
    expect(r, r("send", "pilot", "DO_BETA", "--ask"), "BETA")
    rows = json.loads(r("history", "pilot", "--json", "--limit", "128"))["rows"]
    assert "COMPACT" in live.trace and any(e["event"] == "compaction" for e in rows), (live.trace, [e["event"] for e in rows])
    data = expect(r, r("send", "pilot", "DO_GAMMA", "--ask"), "GAMMA")
    after = data[data.rindex("SUMMARY_FIXTURE"):]
    assert "ROLE_FIXTURE" in data, "Codex lost its instructions"
    assert "<regent-context>" in after and "CHANGED_FIXTURE" in after, after[:1500]
    assert show(r)["session"] == session
    print("codex compacted in the same session, kept its instructions, and the next prompt carried the changed role", flush=True)


def model(r, project, env):
    r("new", "pilot", "-H", "codex", "--permission-mode", "bypassPermissions")
    assert not show(r)["model"]
    expect(r, r("send", "pilot", "DO_ALPHA", "--ask"), "ALPHA")
    assert show(r)["model"] == "gpt-5.4"
    file = Path(env["CODEX_HOME"]) / "config.toml"
    text = file.read_text()
    assert 'model = "gpt-5.4"' in text
    file.write_text(text.replace('model = "gpt-5.4"', 'model = "gpt-5.3-codex"'))
    r("set", "pilot", "--instructions", "Be brief.")
    until(lambda: not show(r)["host"], seconds=10)
    expect(r, r("send", "pilot", "DO_BETA", "--ask"), "BETA")
    assert show(r)["model"] == "gpt-5.4" and ("BETA", "gpt-5.4") in ran, ran
    commands["CHILD"] = dict(cmd='"$REGENT_CLI" create --name child')
    expect(r, r("send", "pilot", "DO_CHILD", "--ask"), "CHILD")
    child = json.loads(r("show", "child", "--json"))
    assert (child["parent"], child["harness"], child["model"]) == (show(r)["id"], "codex", "gpt-5.4"), child
    r("new", "later", "-H", "codex")
    r("wait", r("send", "later", "DO_GAMMA", "--ask"), "--timeout", "20")
    assert json.loads(r("show", "later", "--json"))["model"] == "gpt-5.3-codex" and ("GAMMA", "gpt-5.3-codex") in ran, ran
    print("codex named its own model, and the Thread and its child kept it when the user's default changed", flush=True)


if __name__ == "__main__":
    blocked = 0
    for name in sys.argv[1:] or ["skills", "approvals", "sandbox", "background", "compact", "model"]:
        for state in (seen, ran, commands, results, called):
            state.clear()
        gate.clear()
        held.clear()
        try:
            with scratch("codex") as (r, project, env):
                globals()[name](r, project, env)
        except SystemExit as stop:
            blocked = stop.code
    sys.exit(blocked)
