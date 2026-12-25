"""The delegation examples in docs/user/examples, run as shipped. Only model names, the
harness of the reviewer, and the layout they name are replaced. gh, Rex, and Claude's
TUI are local stand-ins, and every repository is made here."""
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
from scratch import cli, config, git, home, read, repo, run, until

root = Path(__file__).resolve().parents[1]
examples = root / "docs/user/examples"
bin_dir = home / "bin"
bin_dir.mkdir()
os.environ.update(PATH=f"{bin_dir}:{cli.parent}:{os.environ['PATH']}", FIXTURE=str(home),
                  GH_CONFIG_DIR=str(home / "gh-config"), REGENT_REX=str(bin_dir / "rex"))
for name in ("GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"):
    os.environ.pop(name, None)


def program(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!{sys.executable}\n" + text)
    path.chmod(0o700)


program(bin_dir / "gh", r'''
import os, sys
from pathlib import Path
assert sys.argv[1:7] == ["api", "--include", "--hostname", "github.com", "--method", "GET"], sys.argv
path = sys.argv[7]
print("HTTP/2.0 200 OK\nContent-Type: application/json\n")
kind = "direct" if path == "/repos/acme/demo/pulls/8" else "branch"
assert kind == "direct" or path == "/repos/acme/demo/pulls?state=all&per_page=100&head=acme%3Afix", path
print((Path(os.environ["FIXTURE"]) / kind).read_text())
''')

# Claude's TUI as the plugin sees it: it takes any number of turns, and stays until closed.
# A turn ends once finish-NAME exists. type-NAME has the person type a prompt, and what it
# holds is a script that the agent runs in that turn.
program(bin_dir / "claude", r'''
import json, os, subprocess, sys, time
from pathlib import Path
args = sys.argv[1:]
session = args[args.index("--resume" if "--resume" in args else "--session-id") + 1]
home, name = Path(os.environ["REGENT_HOME"]), os.environ["REGENT_AGENT"]
(home / f"fake-{session}").touch()
def hook(event, **data):
    subprocess.run(["sh", os.environ["PLUGIN"] + "/hooks/launch.sh", event], check=True, text=True,
                   input=json.dumps(dict(session_id=session, **data)), stdout=subprocess.DEVNULL)
def note(event, text=""):
    with (home / "tui").open("a") as f:
        f.write(json.dumps([name, event, text]) + "\n")
hook("SessionStart", source="startup")
note("open")
while True:
    if (home / f"type-{name}").exists():
        script = (home / f"type-{name}").read_text()
        (home / f"type-{name}").unlink()
        hook("UserPromptSubmit", prompt="typed by a person")
        done = subprocess.run(["sh", "-c", script], capture_output=True, text=True,
                              env=dict(os.environ, CLAUDE_CODE_SESSION_ID=session))
        hook("Stop", last_assistant_message="to the person")
        note("typed", done.stdout or done.stderr)
    waiter = subprocess.Popen([os.environ["REGENT_CLI"], "_rewake", str(os.getpid())], text=True,
                              stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    waiter.stdin.write(json.dumps(dict(session_id=session)))
    waiter.stdin.close()
    while waiter.poll() is None and not (home / f"type-{name}").exists():
        time.sleep(.05)
    if waiter.poll() is None:
        waiter.terminate()
        waiter.wait()
        continue
    if waiter.returncode != 2:
        time.sleep(.1)
        continue
    prompt = waiter.stderr.read()
    hook("UserPromptSubmit", prompt=prompt)
    note("turn", prompt)
    while not (home / f"finish-{name}").exists():
        time.sleep(.05)
    hook("Stop", last_assistant_message=f"{name} answers from its TUI")
''')
os.environ["PLUGIN"] = str(root / "plugins/regent")

# Opens the command in a new "block", as the example layouts do in Rex.
pane = r'''
import json, os, subprocess, sys
from pathlib import Path
request = json.load(sys.stdin)
home = Path(os.environ["REGENT_HOME"])
with (home / "opened").open("a") as f:
    f.write(json.dumps(request) + "\n")
count = len((home / "opened").read_text().splitlines())
subprocess.Popen(request["command"], cwd=request["cwd"], start_new_session=True,
                 env=dict(HOME=str(home), PATH="/usr/bin:/bin", TERM="xterm", REX_BLOCK=f"block:pane-{count}"),
                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
'''
# The shipped roles name their layouts in the default configuration directory.
for owner in {home, Path(os.environ["HOME"])}:
    (owner / ".config").mkdir(exist_ok=True)
    (owner / ".config/regent-blood").symlink_to(config)
for name in ("float", "float-minimized"):
    program(config / f"layouts/{name}.sh", pane)
(config / "config.toml").write_text('[layouts]\ndesk = "layouts/float.sh"\n')
shutil.copytree(examples / "hooks", config / "hooks")
roles = config / "roles"
roles.mkdir()


def install(role, *changes):
    """Copy a role as the guide says to: its model is the reader's to fill in."""
    text = re.sub(r"<your [^>]+>", "fixture-model", (examples / f"roles/{role}.toml").read_text())
    for old, new in changes:
        assert old in text, (role, old)
        text = text.replace(old, new)
    (roles / f"{role}.toml").write_text(text)


def opened(name=None):
    log = home / "opened"
    items = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return [item for item in items if name in (None, item["thread"]["name"])]


def seen(name, event):
    log = home / "tui"
    items = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return [text for who, what, text in items if (who, what) == (name, event)]


def prompts(name):
    log = home / f"prompts-{name}"
    return log.read_text().split("\n----\n")[:-1] if log.exists() else []


def tool(verb, **args):
    """The shell form of an agent's tool call, with the credentials of its launch."""
    return f"printf %s {shlex.quote(json.dumps(args))} | \"$REGENT_CLI\" _tool {verb}"


def types(name, script):
    """The person types in this Thread's TUI, and the agent runs the script."""
    before = len(seen(name, "typed"))
    draft = home / "draft"
    draft.write_text(script)
    draft.rename(home / f"type-{name}")
    until(lambda: len(seen(name, "typed")) > before, 20)
    return seen(name, "typed")[-1]


def attached(name):
    return read("show", name)["attached"]


def settled(name):
    """Every hook this Thread had has ended, and none failed."""
    def check():
        jobs = read("show", name)["hooks"]
        return all(h["ended"] for h in jobs) and jobs
    jobs = until(check, 20)
    assert not any(h["error"] for h in jobs), jobs
    return jobs


def project():
    path = repo(home / "demo")
    git(path, "remote", "add", "origin", "https://github.com/acme/demo.git")
    run("project", "add", str(path))
    return path


def pull(draft=False, merged=None):
    data = dict(number=8, title="Fix it", state="closed" if merged else "open", draft=draft, merged_at=merged,
                closed_at=merged, updated_at="2026-01-01T00:00:00Z", base=dict(ref="main"),
                head=dict(ref="fix", repo=dict(full_name="acme/demo", owner=dict(login="acme"))))
    # Regent reads these at any time, and waits 20s after a read that failed.
    for name, value in dict(branch=[data], direct=data).items():
        (home / "new").write_text(json.dumps(value))
        (home / "new").replace(home / name)


URL = "https://github.com/acme/demo/pull/8"


def follow():
    """A reviewer opens beside its parent, closes with it, and closes once it has replied."""
    path = project()
    pull()
    install("reviewer", ('harness = "codex"', 'harness = "claude"'))
    run("new", "lead", cwd=path)
    lead = read("show", "demo:lead")["id"]
    run("attach", lead, "--layout", "desk", "--rex-block", "block:desk")
    until(lambda: attached(lead))
    block = read("show", lead)["block"]
    # What the request-review skill has the implementor do.
    task = f"Review pull request {URL}. Its branch is fix; compare it with main."
    rev = json.loads(types("lead", tool("create", role="reviewer", name="rev", task=task)))["id"]
    until(lambda: attached(rev), 20)
    request, = opened("rev")
    assert request["origin"] == {"block": block} and request["requestedBy"] == "hook:follow", request
    assert not request["focus"] and request["parent"]["name"] == "lead"
    until(lambda: seen("rev", "turn"))
    assert task in seen("rev", "turn")[0] and not prompts("rev"), "its first turn runs in the pane"
    until(lambda: read("show", rev)["reviews"]["linked"]["state"] == "open")
    assert "#8 open" in run("list", "--all") and not read("show", lead)["reviews"]["linked"]["number"]
    # The Reply goes to the parent's TUI, and the pane closes.
    (home / "finish-rev").touch()
    until(lambda: seen("lead", "turn"), 20)
    assert "rev answers from its TUI" in seen("lead", "turn")[0]
    (home / "finish-lead").touch()
    until(lambda: not attached(rev), 20)
    assert read("show", rev)["detached_by"] == "hook:follow"
    settled(rev)

    # Reopening the parent leaves a reviewer without work alone.
    run("detach", lead)
    until(lambda: not attached(lead))
    run("attach", lead, "--layout", "desk", "--rex-block", "block:desk")
    until(lambda: attached(lead))
    settled(rev)
    assert len(opened("rev")) == 1 and not attached(rev)
    run("detach", lead)
    until(lambda: not attached(lead))

    # One with work opens with the parent and closes with it, and goes on headless.
    (home / "finish-rev").unlink()
    again = run("send", rev, "--ask", 'sh: until [ -e "$REGENT_HOME/headless-rev" ]; do sleep 0.1; done; echo from headless')
    until(lambda: read("show", rev)["turn"])
    run("attach", lead, "--layout", "desk", "--rex-block", "block:desk")
    until(lambda: attached(rev), 40)
    assert opened("rev")[1]["origin"] == {"block": read("show", lead)["block"]}
    run("detach", lead)
    until(lambda: not attached(rev), 20)
    settled(rev)
    (home / "headless-rev").touch()
    assert run("wait", again, "--timeout", "30s", timeout=35) == "from headless"

    # The person typed in the pane that the hook opened, so it is theirs now.
    job = "until [ -e \"$REGENT_HOME/job\" ]; do sleep 0.1; done; echo job done"
    again = run("send", rev, "--ask", f'sh: "$REGENT_CLI" run -- sh -c {shlex.quote(job)}')
    until(lambda: read("show", again)["state"] == "Waiting", 20)
    run("attach", lead, "--layout", "desk", "--rex-block", "block:desk")
    until(lambda: attached(rev), 40)
    assert read("show", rev)["attached_by"] == "hook:follow"
    types("rev", "true")
    run("detach", lead)
    until(lambda: not attached(lead))
    (home / "finish-rev").touch()
    (home / "job").touch()
    assert run("wait", again, "--timeout", "20s", timeout=25) == "rev answers from its TUI"
    settled(rev)
    assert attached(rev), "the hook closed a TUI the person typed in"
    run("detach", rev)
    until(lambda: not attached(rev))
    (home / "finish-rev").unlink()

    # A pane the person opened is theirs, even while it opens. Leaving it is not a failure.
    again = run("send", rev, "--ask", "wait for the pane")
    run("attach", rev, "--rex-block", "block:desk")
    until(lambda: attached(rev), 20)
    (home / "finish-rev").touch()
    assert run("wait", again, "--timeout", "20s", timeout=25)
    settled(rev)
    assert attached(rev), "the hook closed a TUI the person opened"
    left = subprocess.run([cli, "detach", "no-such-thread"], cwd=home, capture_output=True)
    assert left.returncode == 1, "a failure must not look like a TUI left open"
    run("detach", rev)
    until(lambda: not attached(rev))
    assert not [i for i in read("_inbox")["items"] if i["kind"] == "hook"]



def review():
    """The worker's hook starts one reviewer when its pull request is ready, and the worker's
    own Reply waits for the review, though the checks end first."""
    # The usual SDK double, but a reviewer's turn lasts until the test says so.
    (home / "sdk.mjs").write_text(f'''
import {{ existsSync }} from "node:fs"
import {{ query as real }} from "{root}/tests/claude.mjs"
const {{ REGENT_HOME: home, REGENT_AGENT: name }} = process.env
export const query = ({{ prompt, options }}) => real({{ options, prompt: (async function* () {{
  for await (const message of prompt) {{
    while (name.includes("-review-") && !existsSync(home + "/reviewed")) await new Promise(r => setTimeout(r, 50))
    yield message
  }}
}})() }})
''')
    os.environ["REGENT_CLAUDE_SDK"] = str(home / "sdk.mjs")
    path = project()
    pull(draft=True)
    install("worker")
    install("reviewer", ('harness = "codex"', 'harness = "claude"'))
    checks = "until [ -e \"$REGENT_HOME/checks\" ]; do sleep 0.1; done; echo checks passed"
    task = f'Implement it.\nsh: "$REGENT_CLI" run --timeout 90s -- sh -c {shlex.quote(checks)}'
    made = json.loads(run("create", "--role", "worker", "--name", "fix", "--json", task, cwd=path, timeout=40))
    fix = made["id"]
    state = lambda ident: read("show", ident)["state"]
    until(lambda: state(made["request"]) == "Waiting", 30)
    until(lambda: read("show", fix)["reviews"]["pulls"], 20)
    settled(fix)
    assert len(read("list", "--all")) == 1, "a draft waits"
    pull()
    run("pr", "refresh", fix)
    name = "demo:fix-review-demo-8"
    until(lambda: any(t["name"] == name[5:] for t in read("list", "--all")), 20)
    settled(fix)
    rev = read("show", name)
    assert rev["creator"] == "hook:review" and rev["parent"] == fix and rev["dir"] == read("show", fix)["dir"]
    until(lambda: read("show", name)["reviews"]["linked"]["state"] == "open")
    turn = until(lambda: read("show", name)["turn"], 20)
    assert read("show", turn[0])["body"] == f"Review pull request {URL}. Its branch is fix; compare it with main."
    # Another Request, taken while the review is open, waits for it like the first.
    also = run("send", fix, "--ask", "Also update the notes.")
    until(lambda: any("Also update the notes." in p for p in prompts("fix")), 20)
    until(lambda: state(also) == "Waiting", 20)
    (home / "checks").touch()
    # The command's own Reply, as the task names those words too.
    until(lambda: any("from run-" in p and "checks passed" in p for p in prompts("fix")), 20)
    until(lambda: not read("show", fix)["turn"])
    assert state(made["request"]) == state(also) == "Waiting", "the open review holds each Reply"
    # The same event again, as after a daemon that died: no second reviewer.
    event, = read("hooks", "test", "post-pr-change", fix)
    for _ in range(2):
        subprocess.run([config / "hooks/review-pr.sh"], input=json.dumps(event["input"]), text=True, check=True, cwd=event["cwd"], timeout=20)
    assert len(read("list", "--all")) == 2
    (home / "reviewed").touch()
    reply = run("wait", made["request"], "--timeout", "30s", timeout=35)
    assert "fix-review-demo-8" in reply and "Review pull request" in reply, reply
    assert "Review pull request" in run("wait", also, "--timeout", "30s", timeout=35)
    assert sum("Review pull request" in p for p in prompts("fix")) == 2, "a turn for each"
    pull(merged="2099-01-01T00:00:00Z")
    run("pr", "refresh", fix)
    until(lambda: read("show", fix)["reviews"]["pulls"][0]["state"] == "merged", 20)
    settled(fix)
    assert len(read("list", "--all")) == 2


def shared():
    """A Reply that goes to the parent and the creator holds what both of them serve."""
    for name in ("lead", "maker"):
        run("new", name, "-H", "none")
    owed = [run("send", name, "--ask", "Finish it.") for name in ("lead", "lead", "maker")]
    states = lambda: [read("show", ident)["state"] for ident in owed]
    def turn(name, answer):
        given = run("next", name)
        run("settle", name, data=answer)
        return given
    run("next", "maker")
    run("create", "--name", "check", "-H", "none", "--parent", "lead", "--reply", "parent,creator",
        "Check it.", actor="maker")
    run("settle", "maker", data="waiting")
    turn("lead", "waiting")
    turn("lead", "waiting")
    assert states() == ["Waiting"] * 3
    turn("check", "It is correct.")
    for name, ident in (("maker", owed[2]), ("lead", owed[0]), ("lead", owed[1])):
        assert read("show", ident)["state"] == "Waiting"
        assert "It is correct." in turn(name, f"{name} is done")
        assert read("show", ident)["reply"] == f"{name} is done"
    assert states() == ["Done"] * 3 and not run("next", "lead")


def fanout():
    """One create hands out several checks, and their Replies come back together."""
    path = project()
    install("ui-check", ('harness = "codex"', 'harness = "claude"'))
    slow = 'sh: until [ -e "$REGENT_HOME/second" ]; do sleep 0.1; done; echo settings work'
    batch = json.loads(run("create", "--role", "ui-check", "--json", "Check the login form.", slow, cwd=path))
    assert [t["name"] for t in batch["targets"]] == ["ui-check-1", "ui-check-2"] and batch["wake"] == "all"
    first, second = batch["targets"]
    until(lambda: read("show", first["request"])["state"] == "Done", 20)
    assert read("show", second["request"])["state"] == "Running"
    (home / "second").touch()
    both = run("wait", batch["batch"], "--timeout", "20s", timeout=25)
    assert "Check the login form." in both and "settings work" in both
    for item in batch["targets"]:
        a = read("show", item["id"])
        assert a["model"] == "fixture-model" and a["dir"] == str(path) and not a["attached"]
    piped = json.loads(run("create", "--role", "ui-check", "--json", "-", data="- one\n- two\n", cwd=path))
    assert "- one - two" in run("wait", piped["request"], "--timeout", "20s", timeout=25)
    # The implementor does the same from its tool, and is woken once.
    (home / "second").unlink()
    run("new", "maker", cwd=path)
    call = tool("create", role="ui-check", targets=[dict(task="Check the menu."), dict(task=slow)])
    top = run("send", "demo:maker", "--ask", "sh: " + call)
    until(lambda: read("show", top)["state"] == "Waiting", 20)
    until(lambda: any("Check the menu." in p for p in prompts("ui-check-4")), 20)
    assert len(prompts("maker")) == 1
    (home / "second").touch()
    run("wait", top, "--timeout", "20s", timeout=25)
    woken = prompts("maker")
    assert len(woken) == 2 and "Check the menu." in woken[1] and "settings work" in woken[1], woken[1:]


def ensemble():
    """The same review on three harnesses. One that fails does not hold up the others."""
    path = project()
    install("ensemble-reviewer")
    program(bin_dir / "codex", "import sys\nsys.exit('no codex here')\n")
    skill = (examples / "skills/ensemble-review/SKILL.md").read_text()
    targets = [json.loads(re.sub(r"<your [^>]+>", "fixture-model", t)) for t in re.findall(r"`(\{.*\})`", skill)]
    assert [t["overrides"]["harness"] for t in targets] == ["claude", "codex", "pi"]
    run("new", "maker", cwd=path)
    task = f"Review pull request {URL}. Its branch is fix; compare it with main."
    call = tool("create", role="ensemble-reviewer", task=task, wake="all", targets=targets)
    top = run("send", "demo:maker", "--ask", "sh: " + call)
    until(lambda: read("show", top)["state"] == "Waiting", 20)
    children = [t for t in read("list", "--all") if t["name"] != "maker"]
    assert {t["harness"] for t in children} == {"claude", "codex", "pi"}
    for t in children:
        a = read("show", t["id"])
        assert a["model"] == "fixture-model" and a["effort"] == "high" and a["dir"] == str(path), a
    run("wait", top, "--timeout", "60s", timeout=65)
    woken = prompts("maker")
    assert len(woken) == 2, woken
    for t in children:
        assert re.search(rf"from {t['name']}\b", woken[1]), (t["name"], woken[1])
    assert "pi heard" in woken[1] and woken[1].count(URL) >= 2 and "ensemble-reviewer-2: failed]" in woken[1], woken[1]


def advisor():
    """regent advisor floats a Thread over the pane it was asked from, in that pane's project."""
    path = project()
    install("advisor")
    shutil.copy(examples / "bin/regent-advisor", bin_dir)
    tree = home / "linked tree"
    git(path, "worktree", "add", str(tree), "-b", "side")
    program(bin_dir / "rex", f"""
import json, sys
if sys.argv[1:3] == ["block", "call"]:
    assert sys.argv[3:] == ["-s", "block:desk", "-b", "block:desk", "process"], sys.argv
    print(json.dumps(dict(foreground=dict(cwd={str(tree)!r}))))
else:
    print("{{}}")
""")
    outside = dict(REX_BLOCK="")
    assert "Rex tab" in run("advisor", env=outside, fail=True)
    run("advisor", "--rex-block", "block:desk", env=outside, timeout=40)
    until(lambda: attached("demo:advisor-1"), 20)
    request, = opened()
    assert request["origin"] == {"block": "block:desk"} and request["focus"] and request["requestedBy"] == "human"
    assert request["project"]["root"] == str(path) and request["cwd"] == str(path)
    one = read("show", "demo:advisor-1")
    assert "regent send" in one["instructions"] and one["harness"] == "claude"
    # It talks with the person, then hands the steps to the Thread they name.
    run("new", "target", "-H", "none", cwd=path)
    types("advisor-1", '"$REGENT_CLI" send target "the steps"')
    note, = json.loads(run("next", "demo:target"))
    assert note["body"] == "the steps" and note["from"] == one["id"], note
    run("detach", one["id"])
    until(lambda: read("show", one["id"])["archived"], 20)
    # From its own pane's block. One that still has work stays, and that is no failure.
    run("advisor", env=dict(REX_BLOCK="block:desk"), timeout=40)
    two = read("show", "demo:advisor-1")["id"]
    assert two != one["id"]
    until(lambda: attached(two), 20)
    types("advisor-1", '"$REGENT_CLI" send target --ask "still open"')
    run("detach", two)
    until(lambda: not attached(two), 20)
    until(lambda: read("show", two)["hooks"])
    settled(two)
    assert not read("show", two)["archived"]
    assert not read("_inbox")["items"]


def rex():
    """The advisor and the following reviewer in a private Rex, through the shipped layouts
    and Rex action. Claude's TUI is the stand-in above."""
    from rex_live import private_server
    with private_server() as (private, command, rx, isolated):
        endpoint = isolated["REX_SERVER"]
        # Everything here, regent included, can only reach the private server.
        (bin_dir / "rex").write_text(f"""#!/bin/sh
if [ "$1" = -S ]; then
  [ "$2" = "{endpoint}" ] || exit 95
  exec "{command[0]}" "$@"
fi
exec "{command[0]}" -S "{endpoint}" --autostart=false "$@"
""")
        (bin_dir / "rex").chmod(0o700)
        os.environ["REX_SERVER"] = endpoint
        for name in ("float", "float-minimized"):
            shutil.copy(examples / f"layouts/{name}.sh", config / "layouts")
        path = project()
        pull()
        install("advisor")
        install("reviewer", ('harness = "codex"', 'harness = "claude"'))
        shutil.copy(examples / "bin/regent-advisor", bin_dir)
        tree = home / "linked tree"
        git(path, "worktree", "add", str(tree), "-b", "side")
        desk = json.loads(subprocess.check_output([*command, "new", "desk", "--shell=none", "-c", tree, "--json", "--",
                                                   "/bin/sleep", "300"], text=True, env=isolated, cwd=private, timeout=10))
        window = desk["initial_windows"][0]["window_id"]
        block = desk["initial_windows"][0]["block_ids"][0]

        def beside(name):
            until(lambda: attached(name) and read("show", name)["block"], 40)
            pane = read("show", name)["block"]
            assert pane != block and rx("block", "inspect", "-s", pane, pane)["block"]["window_id"] == window
            return pane

        def minimized():
            layers = json.loads(subprocess.check_output([bin_dir / "rex", "do", "-s", block, "--json", "-e",
                'return rex.call("session.view", { session_id = rex.session_id })'], text=True, timeout=10))
            return json.dumps(layers).count('"minimized"')

        action = (examples / "rex/advisor.lua").read_text()
        action = action.replace("/absolute/path/to/regent", str(cli)).replace("/your/PATH", os.environ["PATH"])
        (home / "init.lua").write_text(action)
        try:
            for start in ([cli, "advisor", "--rex-block", block],
                          [bin_dir / "rex", "do", home / "init.lua", "--action", "regent_advisor", "-s", block, "-b", block]):
                subprocess.run(start, cwd=home, check=True, timeout=60, stdout=subprocess.DEVNULL)
                beside("demo:advisor-1")
                one = read("show", "demo:advisor-1")
                assert one["dir"] == str(path) and one["origin_block"] == block
                run("detach", one["id"])
                until(lambda: read("show", one["id"])["archived"], 20)
                print("advisor floated over its origin and was archived on close", flush=True)
            run("new", "lead", cwd=path)
            run("attach", "demo:lead", "--layout", "desk", "--rex-block", block, timeout=40)
            beside("demo:lead")
            before = minimized()
            rev = json.loads(types("lead", tool("create", role="reviewer", name="rev", task=f"Review {URL}")))["id"]
            beside(rev)
            until(lambda: minimized() > before)
            until(lambda: seen("rev", "turn"), 20)
            (home / "finish-rev").touch()
            until(lambda: seen("lead", "turn"), 20)
            until(lambda: not attached(rev), 20)
            settled(rev)
            print("reviewer opened minimized in its parent's tab and closed after its Reply", flush=True)
        finally:
            run("daemon", "stop")


{"follow": follow, "review": review, "shared": shared, "fanout": fanout, "ensemble": ensemble, "advisor": advisor, "rex": rex}[sys.argv[1]]()
