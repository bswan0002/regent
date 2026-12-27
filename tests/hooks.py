"""All event traffic stays in an e2e.sh fixture. The hook invokes the tested CLI."""
import concurrent.futures
import json
import sys
from pathlib import Path
from scratch import config, home, read, run, until

settings = config / "config.toml"
roles = config / "roles"
roles.mkdir()
record = home / "events"
script = config / "fixture"
script.write_text(r'''#!/usr/bin/env python3
import json, os, subprocess, sys, time
from pathlib import Path
event = json.load(sys.stdin)
home = Path(os.environ["REGENT_HOME"])
thread = event["thread"]
name = thread["name"]
hook = event["hook"]
event["cwd"] = os.getcwd()
assert os.environ["REGENT_STATE_DIR"] == os.environ["REGENT_HOME"]
with (home / "events").open("a") as f:
    f.write(json.dumps(event) + "\n")

def regent(*args, fail=False):
    p = subprocess.run(["regent", *args], capture_output=True, text=True, timeout=6)
    assert bool(p.returncode) == fail, (args, p.stderr)
    return p.stdout

if hook == "timeout":
    time.sleep(90)
if hook == "gate":
    (home / "start").touch()
    for _ in range(120):
        if (home / "release").exists():
            break
        time.sleep(.05)
    (home / "opened").touch()
if hook == "check":
    regent("inbox")
    # What ends a loop of hooks, and a stop that would wait for this hook.
    for words in [f"budget {thread['id']} --reset", f"set {thread['id']} --wake-budget 99",
                  f"set {thread['id']} --wake-budget=99", "daemon stop"]:
        p = subprocess.run(["regent", *words.split()], capture_output=True, text=True, timeout=6)
        assert p.returncode and "a hook cannot" in p.stdout + p.stderr, (words, p.stdout, p.stderr)
    # The owner of a Request still decides who may cancel it.
    p = subprocess.run(["regent", "cancel", os.environ["THEIRS"]], capture_output=True, text=True, timeout=6)
    assert p.returncode and "only the requester" in p.stderr, p.stderr
    regent("cancel", regent("send", thread["id"], "--ask", "withdrawn").strip())
    place = home / "code"
    place.mkdir()
    for words in ["project list", "daemon status", "rename kept moved", "archive moved", f"unarchive {os.environ['KEPT']}",
                  f"project add {place} --name p", "project rename p q", "project rm q", f"init {place} --yes --no-plugin --name again",
                  f"read {os.environ['MAIL']}", f"answer {os.environ['ASKED']} yes",
                  f"set {thread['id']} --effort high", f"history {thread['id']} --native"]:
        p = subprocess.run(["regent", *words.split()], capture_output=True, text=True, timeout=6)
        # init also reports on this machine's harnesses.
        assert not p.returncode or words.startswith("init") and "a hook" not in p.stderr, (words, p.stdout, p.stderr)
    regent("ask", "may I")
    assert regent("run", "--", "echo", "ran").strip()
    regent("send", thread["id"], "from hook")
    regent("create", "--name", "wide", "-H", "none", "--permission-mode", "auto")
    regent("create", "--name", "capped", "-H", "none")
    made = home / "made"
    regent("create", "--name", "raw", "-H", "none", "-w", f"mkdir -p '{made}'; echo '{made}'")
    regent("create", "--name", "placed", "-d", str(place), "--", "cat")
    pid = json.loads(regent("daemon", "status", "--json"))["pid"]
    regent("daemon", "restart")
    assert json.loads(regent("daemon", "status", "--json"))["pid"] != pid
    (home / "checks-passed").touch()
if hook == "free":
    regent("create", "--name", "uncapped", "-H", "none", "--permission-mode", "auto")
if hook == "error" and not (home / "fixed").exists():
    sys.exit(7)
if hook == "again":
    regent("budget", thread["id"], "--reset", fail=True)
    regent("send", thread["id"], "--ask", "again")
if hook == "loop":
    regent("create", "--role", "recursive", "-H", "none")
''')
script.chmod(0o700)


def records():
    if not record.exists():
        return []
    return [json.loads(line) for line in record.read_text().splitlines()]


def seen(hook):
    return [event for event in records() if event["hook"] == hook]


def idle(name):
    jobs = read("show", name)["hooks"]
    return jobs and all(h["ended"] for h in jobs)


def layers():
    root = home / "project"
    root.mkdir()
    run("project", "add", str(root))
    settings.write_text("""[hooks.post-create]
global = "fixture"
bad = []
second = "fixture"
[hooks.post-attention]
alert = "fixture"
[hooks.post-archive]
archived = "fixture"
""")
    (roles / "worker.toml").write_text("""[hooks.post-create]
replaced = "fixture"
[hooks.post-request-start]
request = "fixture"
[hooks.post-request-end]
ending = "fixture"
""")
    project = config / "projects/project.toml"
    project.write_text(project.read_text() + """
[hooks.post-create]
project = "fixture"
[roles.worker.hooks.post-create]
overrides = "fixture"
""")
    assert "disabled" in run("hooks", cwd=root)
    out = read("create", "--name", "one", "-r", "worker", "-H", "none", "please work", cwd=root)
    until(lambda: idle(out["id"]))
    actual = records()
    assert [e["hook"] for e in actual] == ["global", "second", "project", "overrides", "request"], actual
    for item in actual:
        assert item["cwd"] == str(root) and item["version"] == 1 and item["depth"] == 0
        assert item["parent"] is None and item["thread"]["id"] == out["id"]
        assert item["thread"]["run"] == "" and item["thread"]["lease"] == ""
    test = read("hooks", "test", "post-request-start", out["id"])
    assert test[0]["input"]["request"] == actual[-1]["request"]
    assert actual[-1]["request"]["task"] == "please work" and actual[-1]["request"]["kind"] == "create"
    assert actual[-1]["request"]["summary"] is None
    assert records() == actual
    run("next", out["id"])
    run("settle", out["id"], data="complete")
    until(lambda: seen("alert"))
    assert seen("ending")[0]["request"]["reply"] == "complete"
    assert seen("alert")[0]["attention"]["action"] == out["request"] + ".r"
    run("archive", out["id"])
    until(lambda: seen("archived"))
    assert seen("archived")[0]["thread"]["archived"]


def permissions():
    parent = read("create", "-H", "none", "--name", "parent")
    run("send", "human", "unread", actor=parent["id"])
    mail = run("send", "human", "marked", actor=parent["id"])
    asked = run("ask", "ready?", actor=parent["id"])
    theirs = run("send", "parent", "--ask", "keep this")
    (roles / "limited.toml").write_text('permission_mode="manual"\n[hooks.post-create]\ncheck="fixture"\n')
    (roles / "human.toml").write_text('permission_mode="manual"\n[hooks.post-create]\nfree="fixture"\n')
    kept = read("new", "kept", "-H", "none")["id"]
    text = script.read_text()
    for name, value in {"KEPT": kept, "MAIL": mail, "ASKED": asked, "THEIRS": theirs}.items():
        text = text.replace(f"os.environ['{name}']", repr(value)).replace(f'os.environ["{name}"]', repr(value))
    script.write_text(text)
    child = read("create", "-r", "limited", "-H", "none", "--name", "child", actor=parent["id"])
    until(lambda: idle(child["id"]), 20)
    assert (home / "checks-passed").exists(), read("show", child["id"])["hooks"]
    a = read("show", "capped")
    assert a["creator"] == "hook:check" and a["permission"] == "manual"
    moved = read("show", kept)
    assert moved["name"] == "moved" and not moved["archived"]
    assert read("show", "wide")["permission"] == "auto"
    assert read("show", "raw")["dir"] == str(home / "made")
    placed = read("show", "placed")
    assert placed["harness"] == "exec" and placed["dir"] == str(home / "code"), placed
    question = read("show", asked)
    assert question["answered_by"] == "hook:check" and question["reply"] == "yes", question
    assert read("show", theirs)["state"] == "Queued"
    inbox = run("inbox")
    assert "unread" in inbox and "marked" not in inbox and "may I" in inbox, inbox
    assert "from hook" in run("next", child["id"])
    assert read("show", "child")["budget"] == 19
    run("create", "-r", "human", "-H", "none", "--name", "direct")
    until(lambda: idle("direct"))
    assert read("show", "uncapped")["permission"] == "auto"
    run("list", env={"REGENT_HOOK_CREDENTIAL": "job-1:expired"}, fail=True)


def prestart():
    settings.write_text("[hooks.pre-start]\ngate='fixture'\n")
    a = read("create", "--name", "worker", "sh: test -e \"$REGENT_HOME/opened\" && echo ready")
    until(lambda: (home / "start").exists())
    assert read("show", a["id"])["host"] == 0
    run("daemon", "restart")
    (home / "release").touch()
    assert run("wait", a["request"], "--timeout", "5s") == "ready"
    assert len(seen("gate")) == 1
    (home / "start").unlink()
    (home / "release").unlink()
    run("new", "attached")
    until(lambda: (home / "start").exists())
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        wrapper = pool.submit(run, "attach", "attached", "--here")
        assert not read("show", "attached")["attached"]
        (home / "release").touch()
        until(lambda: read("show", "attached")["attached"])
        assert run("send", "attached", "end", "--wait") == "from the TUI"
        wrapper.result()


def failures():
    settings.write_text("[hooks.post-request-start]\nerror='fixture'\n[hooks.post-attention]\nwarn='fixture'\n")
    run("new", "one", "-H", "none")
    run("send", "one", "--ask", "first")
    until(lambda: seen("warn"))
    run("send", "one", "--ask", "second")
    until(lambda: idle("one"))
    assert len(seen("warn")) == 1
    item, = read("_inbox")["items"]
    assert item["kind"] == "hook" and not item["seen"]
    run("seen", item["id"])
    assert read("_inbox")["items"][0]["seen"]
    (home / "fixed").touch()
    run("send", "one", "--ask", "last")
    until(lambda: idle("one"))
    assert not read("_inbox")["items"]
    assert read("inbox", "--all")["items"][0]["resolved"]
    settings.write_text("[hooks.pre-start]\nerror='fixture'\n")
    (home / "fixed").unlink()
    run("new", "bot")
    assert "continued" in run("send", "bot", "--wait", "continued")
    assert any(i["kind"] == "hook" for i in read("_inbox")["items"])
    run("daemon", "restart")
    assert not any(i["kind"] == "hook" for i in read("_inbox")["items"])


def chain():
    (roles / "recursive.toml").write_text("[hooks.post-create]\nloop='fixture'\n")
    run("create", "-r", "recursive", "-H", "none")
    until(lambda: any("recursive" in i["summary"] for i in read("_inbox")["items"]), 15)
    assert [e["depth"] for e in records()] == list(range(9))
    assert len(read("list")) == 10


def names():
    """Two hooks of one name. Neither may cancel what the other sent."""
    for role in ("one", "two"):
        path = config / f"{role}.sh"
        path.write_text(f"""#!/bin/sh
cat > /dev/null
[ {role} = one ] || regent cancel "$(cat "$REGENT_HOME/sent")" > "$REGENT_HOME/refused" 2>&1 && regent send target --ask {role} > "$REGENT_HOME/sent"
echo $? > "$REGENT_HOME/{role}"
""")
        path.chmod(0o700)
        (roles / f"{role}.toml").write_text(f"[hooks.post-create]\ncheck='./{role}.sh'\n")
    run("new", "target", "-H", "none")
    for role in ("one", "two"):
        run("new", role, "-r", role, "-H", "none")
        until(lambda: idle(role))
    assert "only the requester" in (home / "refused").read_text(), (home / "refused").read_text()
    assert read("show", (home / "sent").read_text().strip())["state"] == "Queued"


def stopping():
    """The emergency channel asks no daemon, so the refusal cannot be the daemon's."""
    pid = read("daemon", "status")["pid"]
    locator = home / "endpoint"
    sock = Path(locator.read_text()) if locator.exists() else home / "api.sock"
    aside = sock.with_suffix(".aside")
    sock.rename(aside)
    try:
        assert "a hook cannot stop" in run("daemon", "stop", env={"REGENT_HOOK_CREDENTIAL": "gone:dead"}, fail=True)
    finally:
        aside.rename(sock)
    assert read("daemon", "status")["pid"] == pid


def budget():
    """A hook that starts the turn that runs it. Each turn is a new chain, so only the wake budget ends it."""
    (roles / "echo.toml").write_text("[hooks.post-request-end]\nagain='fixture'\n")
    run("new", "one", "-r", "echo", "--wake-budget", "3", "--", "cat")
    run("send", "one", "--ask", "first")
    until(lambda: read("budget", "one")["held"], 20)
    until(lambda: idle("one"))
    assert read("budget", "one")["left"] == 0 and len(seen("again")) == 4, len(seen("again"))
    assert {e["depth"] for e in seen("again")} == {0}


def modes():
    settings.write_text("""[hooks.post-attach]
attached='fixture'
[hooks.post-detach]
detached='fixture'
[hooks.post-parent-attach]
parent-open='fixture'
[hooks.post-parent-detach]
parent-close='fixture'
""")
    run("new", "one")
    run("new", "two", "--parent", "one", "-H", "none")
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        wrapper = pool.submit(run, "attach", "one", "--here", env={"REX_BLOCK": "block:fixture"})
        until(lambda: seen("parent-open"))
        assert run("send", "one", "end", "--wait") == "from the TUI"
        wrapper.result()
    until(lambda: seen("parent-close") and seen("detached"))
    assert seen("parent-open")[0]["parent"]["name"] == "one"
    assert seen("parent-close")[0]["thread"]["name"] == "two"
    for item in records():
        assert item["attach"]["block"] == "block:fixture", item["attach"]


def timeouts():
    (roles / "pre.toml").write_text("[hooks.pre-start]\ntimeout='fixture'\n")
    (roles / "post.toml").write_text("[hooks.post-create]\ntimeout='fixture'\n")
    pre = read("create", "-r", "pre", "--name", "pre", "sh: echo ready")
    run("create", "-r", "post", "--name", "post", "-H", "none")
    until(lambda: len(seen("timeout")) == 2)
    assert not read("show", "pre")["host"]
    assert run("wait", pre["request"], "--timeout", "45s", timeout=48) == "ready"
    until(lambda: idle("post"), 45)
    for name, duration in (("pre", 30), ("post", 60)):
        h, = read("show", name)["hooks"]
        assert "timed out" in h["error"] and duration * 1000 <= h["ended"] - h["started"] < (duration + 8) * 1000, h


{"timeouts": timeouts, "layers": layers, "permissions": permissions, "prestart": prestart, "failures": failures,
 "chain": chain, "budget": budget, "names": names, "stopping": stopping, "modes": modes}[sys.argv[1]]()
