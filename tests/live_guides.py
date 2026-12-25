"""Walk main's four guides with real Claude Code, a private Rex and a scripted loopback model.

  REGENT_CLAUDE_SDK=.../sdk.mjs python3 tests/live_guides.py [first|role|handoff|triage]...

guide() runs a command exactly as main's guide prints it, from a shell in the guide's own
~/code/demo, and fails if the pinned guide does not hold that text. changed() runs what this
build needs in its place and says why. docs/guides.md records both.
"""
import contextlib
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import threading
import time

chosen = sys.argv[1:]
sys.argv = [sys.argv[0], "--rex"]  # live.scratch reads its flags here
sys.path.insert(0, str(Path(__file__).parent))
import harness_pty
import live
from live import until

PIN = "83eeed60ff7321e245ab2900202a2fda2dc05ef0"
GUIDES = dict(first="get-started/first-thread", role="guides/write-a-role",
              handoff="guides/hand-off-and-walk-away", triage="guides/triage")
README = "Add a README that explains how to run the tests"
gates = {}
seen = []       # every request that carried a planned task
counts = dict(verbatim=0, changed=0)


def pinned(path):
    found = subprocess.run(["git", "show", f"{PIN}:docs/user/{path}"], cwd=live.ROOT, capture_output=True, text=True)
    assert found.returncode == 0, f"fetch main first: this walk reads its guides from {PIN}"
    return found.stdout


def tool(name, **given):
    return dict(type="tool_use", name=name, input=given)


def write(path, content):
    return lambda cwd: tool("Write", file_path=f"{cwd}/{path}", content=content)


def commit(paths, message):
    return tool("Bash", command=f"git add {paths} && git commit -qm '{message}'", description=message)


def hold(name):
    """Keep the turn open until the test lets it go."""
    gates.setdefault(name, threading.Event())

    def step(cwd):
        gates[name].wait(60)
        return None
    return step


# What the model does with each task, one step per request. A step after hold() waits.
PLANS = {}


def blocks(message):
    content = message["content"]
    return [dict(type="text", text=content)] if isinstance(content, str) else content


def plan_step(request, cwd):
    """The next step is the number of tool results since the task last arrived."""
    found = [((n, i, part["text"].rfind(task)), task)
             for n, m in enumerate(request["messages"]) if m["role"] == "user"
             for i, part in enumerate(blocks(m)) if part["type"] == "text"
             for task in PLANS if task in part["text"]]
    at, key = max(found, default=(None, None))
    if key is None:
        return None, "Nothing to do."
    done = sum(part["type"] == "tool_result" for m in request["messages"][at[0]:] for part in blocks(m))
    steps = []
    for step in PLANS[key]:
        if callable(step) and getattr(step, "__qualname__", "").startswith("hold"):
            if len(steps) == done:
                step(cwd)
            continue
        steps.append(step)
    step = steps[min(done, len(steps) - 1)]
    return key, step(cwd) if callable(step) else step


class Model(live.Model):
    def anthropic(self, request):
        if not request.get("tools"):
            self.server.untooled.append(request)
            step = "Demo"       # a title, or another call that is not the agent's own
        else:
            found = re.search(r"working directory: ([^\n\"\\]+)", json.dumps(request))
            key, step = plan_step(request, found[1].strip() if found else str(self.server.project))
            if key:
                # Claude Code names its entry point, so this tells the TUI from the SDK host.
                seen.append((key, request, "sdk" not in self.headers.get("User-Agent", "")))
        if "status" in step:
            self.send_response(step["status"])
            for name, value in {"Content-Type": "application/json", "x-should-retry": "false", **step.get("headers", {})}.items():
                self.send_header(name, value)
            self.end_headers()
            return self.wfile.write(json.dumps(dict(type="error", error=step["error"])).encode())
        block = dict(type="text", text=step) if isinstance(step, str) else dict(step, id=f"toolu_{next(live.seq):06}")
        usage = dict(input_tokens=120, output_tokens=10, cache_creation_input_tokens=0, cache_read_input_tokens=0)
        stop = "end_turn" if isinstance(step, str) else "tool_use"
        message = dict(id=f"msg_{next(live.seq)}", type="message", role="assistant", content=[block], usage=usage,
                       model=request["model"], stop_reason=stop, stop_sequence=None)
        if not request.get("stream"):
            return self.respond(message)
        text = isinstance(step, str)
        delta = dict(type="text_delta", text=step) if text else dict(type="input_json_delta", partial_json=json.dumps(step["input"]))
        self.sse([
            dict(type="message_start", message={**message, "stop_reason": None, "content": []}),
            dict(type="content_block_start", index=0, content_block=dict(type="text", text="") if text else {**block, "input": {}}),
            dict(type="content_block_delta", index=0, delta=delta),
            dict(type="content_block_stop", index=0),
            dict(type="message_delta", delta=dict(stop_reason=stop, stop_sequence=None), usage=usage),
            dict(type="message_stop"),
        ])


class Shell:
    """A person's shell in the guide's project."""
    def __init__(self, env, root):
        self.env, self.root, self.doc = env, root, None
        self.demo = root / "code/demo"
        self.demo.mkdir(parents=True)
        tools = root / "bin"
        tools.mkdir()
        (tools / "regent").write_text(f'#!/bin/sh\nexec "{live.REGENT}" "$@"\n')
        (tools / "regent").chmod(0o700)
        (tools / "wait-for-go").write_text(f'#!/bin/sh\nuntil [ -e "{root}/go" ]; do sleep .1; done\n')
        (tools / "wait-for-go").chmod(0o700)
        env.update(PATH=f"{tools}:{env['PATH']}", REGENT_CONFIG_DIR=str(root / ".config/regent"), SHELL="/bin/sh")
        (root / ".gitconfig").write_text("[user]\nname=Fixture\nemail=fixture@invalid\n[init]\ndefaultBranch=main\n")
        (self.demo / "package.json").write_text('{"scripts":{"test":"node --test"}}\n')
        self.run("git init -q && git add . && git commit -qm first")

    def run(self, text, code=0, quiet=True, cwd=None, timeout=60):
        done = subprocess.run(["/bin/sh", "-c", text], cwd=cwd or self.demo, env=self.env, capture_output=True, text=True, timeout=timeout)
        out = (done.stdout + done.stderr).strip()
        if not quiet:
            print("$ " + text + ("" if done.returncode == 0 else f"   [exit {done.returncode}]"))
            print("    " + out.replace(str(self.root), "~").replace("\n", "\n    "), flush=True)
        assert code is None or done.returncode == code, (text, done.returncode, out[-1500:])
        return out

    def guide(self, text, instead=None, **opts):
        """Run the guide's text. `instead` maps its placeholders to this run's ids."""
        assert text in self.doc, f"not in the pinned guide: {text}"
        counts["verbatim"] += 1
        for a, b in (instead or {}).items():
            text = text.replace(a, b)
        return self.run(text, quiet=False, **opts)

    def changed(self, was, text, why, **opts):
        assert was in self.doc, f"not in the pinned guide: {was}"
        counts["changed"] += 1
        print(f"# guide: {was}\n# here:  {why}")
        return self.run(text, quiet=False, **opts)

    def json(self, text):
        return json.loads(self.run(text + " --json"))

    def show(self, name):
        return json.loads(self.run(f"regent show {name}"))

    def row(self, name):
        return next(a for a in self.json("regent list") if a["name"] == name)

    def attention(self, kind=None):
        return [i for i in self.json("regent _inbox")["items"] if not i["resolved"] and kind in (None, i["kind"])]


class Terminal:
    """A command in a terminal of its own, which close() shuts like a window."""
    def __init__(self, shell, text):
        print("$ " + text + "   (in a terminal)")
        self.master, slave = pty.openpty()
        # A shell's background job ignores SIGINT, and so would its children: Ctrl-C must work here.
        control = ("import fcntl,os,signal,sys,termios;signal.signal(signal.SIGINT,signal.SIG_DFL);"
                   "fcntl.ioctl(0,termios.TIOCSCTTY,0);os.execv('/bin/sh',['sh','-c',sys.argv[1]])")
        self.child = subprocess.Popen([sys.executable, "-c", control, text], stdin=slave, stdout=slave, stderr=slave,
                                      cwd=shell.demo, env=shell.env, start_new_session=True)
        os.close(slave)
        self.text = ""

    def pump(self, wait=.1):
        if select.select([self.master], [], [], wait)[0]:
            with contextlib.suppress(OSError):
                self.text += os.read(self.master, 65536).decode(errors="replace").replace("\r", "")

    def expect(self, word, seconds=30):
        end = time.monotonic() + seconds
        while word not in self.text:
            assert time.monotonic() < end, (word, self.text[-1500:])
            self.pump()

    def type(self, text):
        os.write(self.master, text.encode())

    def wait(self, seconds=60):
        end = time.monotonic() + seconds
        while self.child.poll() is None:
            assert time.monotonic() < end, self.text[-1500:]
            self.pump()
        self.pump()
        return self.child.returncode

    def close(self):
        os.close(self.master)
        with contextlib.suppress(subprocess.TimeoutExpired):
            self.child.wait(5)
        if self.child.poll() is None:
            self.child.terminate()
            self.child.wait(5)


class Pane:
    """The TUI that attach opened, on the private Rex server only."""
    def __init__(self, shell, name):
        self.shell, self.name = shell, name
        env = shell.env
        assert Path(env["REGENT_REX"]).parent.name.startswith("regent-rex-")
        self.rex = [env["REGENT_REX"], "-S", env["REX_SERVER"], "--autostart=false"]
        until(lambda: shell.show(name)["attached"] and shell.show(name)["block"], 40)
        self.block = shell.show(name)["block"]

    def do(self, verb, *args):
        return subprocess.check_output([*self.rex, verb, "-s", self.block, "-b", self.block, *args],
                                       env=self.shell.env, text=True, timeout=10)

    @property
    def text(self):
        return self.do("capture", "--trim")

    def expect(self, word, seconds=30):
        end = time.monotonic() + seconds
        while word not in self.text:
            assert time.monotonic() < end, (word, self.text[-2500:])
            time.sleep(.2)

    def type(self, text):
        self.do("send", text)
        time.sleep(.4)
        self.do("send-key", "enter")


def trust(shell, *more):
    """Claude Code's own first-run questions, answered as a user would have.

    Auto mode's safety check does not run against a scripted model, and Claude then denies Bash.
    These rules allow the few commands that the plans use in auto mode."""
    path = Path(shell.env["CLAUDE_CONFIG_DIR"]) / "settings.json"
    settings = json.loads(path.read_text()) if path.exists() else {}     # init enabled the plugin here
    path.write_text(json.dumps(dict(settings, permissions=dict(
        allow=["Bash(git add:*)", "Bash(git commit:*)", "Bash(wait-for-go)"]))))
    for path in (shell.demo, *more):
        harness_pty.prepare("claude", path, shell.env)


def first(s):
    PLANS[README] = [lambda cwd: tool("Read", file_path=f"{cwd}/package.json"), hold("readme"),
                     write("README.md", "# demo\n\n## Running the tests\n\nnpm test\n"),
                     'I\'ve added README.md with a "Running the tests" section.']
    PLANS["Now add a CONTRIBUTING.md"] = [write("CONTRIBUTING.md", "Run the tests first.\n"), "Added CONTRIBUTING.md."]
    PLANS["TYPED which script runs them?"] = ["npm test runs them."]
    PLANS["ONE MORE long task"] = [tool("Bash", command="wait-for-go", description="Wait"), hold("last"), "Finished in the TUI."]
    assert "regent init --model sonnet" in s.doc
    t = Terminal(s, "regent init --model sonnet")
    t.expect("project root?")
    for label in ("project root?", "Project name", "Default harness", "Permission mode", "Install the Regent plugin"):
        t.expect(label)
        t.type("\n")
    code = t.wait(90)
    t.close()
    print("    " + t.text.replace(str(s.root), "~").replace("\n", "\n    "))
    assert code == 0 and "fail" not in t.text, code
    print((s.root / ".config/regent/projects/demo.toml").read_text())
    trust(s)
    s.guide(f'regent create "{README}"')
    until(lambda: s.show("general-1")["activity"].startswith("tool") or seen, 40)
    s.guide("regent list")
    assert s.row("general-1")["mode"] == "headless" and s.row("general-1")["turn_state"] == "working"
    t = Terminal(s, "regent peek general-1")
    t.expect("Read")
    gates["readme"].set()
    t.expect("I've added README.md")
    t.type("\x03")
    print("    " + t.text.replace("\n", "\n    "), t.wait(10))
    t.close()
    assert (s.demo / "README.md").exists()
    until(lambda: s.row("general-1")["state"] == "idle")
    s.guide("regent list")
    s.guide("regent attach general-1")
    pane = Pane(s, "general-1")
    pane.expect("Running the tests")
    pane.type("TYPED which script runs them?")
    pane.expect("npm test runs them.")
    s.guide("regent list")
    assert s.row("general-1")["mode"] == "attached"
    pane.type("/exit")
    until(lambda: s.row("general-1")["mode"] == "headless")
    s.guide("regent list")
    s.guide('regent send general-1 "Now add a CONTRIBUTING.md"')
    until(lambda: (s.demo / "CONTRIBUTING.md").exists() and s.row("general-1")["state"] == "idle", 40)
    context = json.dumps(next(r for k, r, _ in reversed(seen) if k == "Now add a CONTRIBUTING.md")["messages"])
    assert README in context and "TYPED which script" in context
    # As main documents, attaching read the first Reply. A note asks for none.
    assert "I've added README.md" in s.run("regent inbox --all", quiet=False)
    # Attaching while a tool runs: the TUI opens when the tool ends, and finishes the turn.
    mid = s.run('regent send general-1 "ONE MORE long task" --ask', quiet=False)
    until(lambda: s.show("general-1")["using_tool"])
    s.guide("regent attach general-1")
    time.sleep(2)
    assert s.row("general-1")["mode"] == "attaching" and s.show("general-1")["using_tool"]
    (s.root / "go").touch()
    pane = Pane(s, "general-1")
    gates["last"].set()
    pane.expect("Finished in the TUI.")
    until(lambda: s.show(mid)["state"] == "Done")
    assert any(tui for key, _, tui in seen if key == "ONE MORE long task"), "the headless host finished the turn"
    # Claude turns channels down in a profile with no login, so Messages came through the hooks.
    assert s.show("general-1")["idle_wake"] == "hook"
    PLANS["Say it once"] = ["Said once."]
    s.run('regent send general-1 "Say it once" --wait')
    assert json.dumps(seen[-1][1]["messages"]).count("Say it once") == 1 and seen[-1][2]
    pane.type("/exit")
    until(lambda: s.row("general-1")["mode"] == "headless")


REVIEW = "Review the changes on branch fix-login against main"
COMMITS = "Review the last three commits"


def fenced(text, start):
    """The guide's own file, from its fenced block."""
    return next(b for b in re.findall(r"```\w*\n(.*?)```", text, re.S) if b.startswith(start))


def role(s):
    PLANS[REVIEW] = [tool("Bash", command="git log --oneline > reviewed", description="Look at the branch"), "Nothing wrong."]
    PLANS[COMMITS] = ["Nothing wrong there either."]
    doc = s.doc
    s.run("regent init --model sonnet --yes --no-plugin")
    trust(s)
    config = s.root / ".config/regent"
    (config / "roles").mkdir()
    (config / "hooks").mkdir()
    reviewer = config / "roles/reviewer.toml"
    reviewer.write_text(fenced(doc, "description"))
    # Sections 2 and 3, with a real flag and variable in place of the placeholders.
    reviewer.write_text(reviewer.read_text() + fenced(doc, "[launch]").replace('"--some-flag", "some-value"', '"--disallowedTools", "NotebookEdit"')
                        + fenced(doc, "[hooks.post-detach]"))
    script = config / "hooks/archive-when-closed.sh"
    script.write_text(pinned("examples/hooks/archive-when-closed.sh"))
    script.chmod(0o755)
    out = s.guide("regent roles")
    rows = {line.split()[0]: line.split()[1:] for line in out.splitlines() if line.startswith("  ")}
    assert rows["model"] == ["opus", "global", f"({reviewer})"] and rows["permission_mode"][:2] == ["manual", "global"], out
    assert "\ngeneral (default)" in out and "\nreviewer: " in out, out
    good = reviewer.read_text()
    reviewer.write_text(good.replace('"manual"', '"careful"'))
    out = s.guide("regent roles")
    broken = out[out.index("Disabled:"):]
    assert "  reviewer: " in broken and "permission_mode" in broken and str(reviewer) in broken and "\ngeneral" in out, out
    for bad in ('args = ["--model", "x"]', 'args = ["value"]', 'args = ["--effort", "low"]', 'env = { REGENT_X = "1" }'):
        reviewer.write_text(re.sub(r"(?m)^args = .*$" if bad.startswith("args") else r"(?m)^env = .*$", bad, good))
        broken = s.run("regent roles").partition("Disabled:")[2]
        print("launch refuses", bad, "→", broken.strip())
        assert "  reviewer: " in broken, bad
    reviewer.write_text(good)
    local = config / "projects/demo.toml"
    local.write_text(local.read_text() + "\n" + fenced(doc, "[roles.reviewer]"))
    s.guide("regent roles")
    r = next(r for r in s.json("regent roles") if r["name"] == "reviewer")
    print({k: r[k] for k in ("model", "effort", "permission", "isolation", "args", "sources")})
    assert r["model"] == "sonnet" and r["effort"] == "high" and any(x.startswith("model=") and "demo.toml" in x for x in r["sources"])
    s.guide(f'regent create --role reviewer "{REVIEW}"')
    a = until(lambda: s.show("reviewer-1")["approvals"], 40)[0]
    print("manual mode asks first:", a["tool"], a["detail"])
    assert not (s.demo / "reviewed").exists()
    s.run(f"regent approve {a['id']}")
    until(lambda: (s.demo / "reviewed").exists() and s.row("reviewer-1")["state"] == "idle")
    asked = next(r for k, r, _ in seen if k == REVIEW)
    text = json.dumps(asked)
    assert "most severe first" in text and "NotebookEdit" not in {t["name"] for t in asked["tools"]} and asked["output_config"]["effort"] == "high", asked.keys()
    print("model", asked["model"], "effort", asked["output_config"])
    s.guide(f'regent create --role reviewer --model sonnet --effort medium "{COMMITS}"')
    until(lambda: s.row("reviewer-2")["state"] == "idle" and any(k == COMMITS for k, *_ in seen), 40)
    assert next(r for k, r, _ in seen if k == COMMITS)["output_config"]["effort"] == "medium"
    # The hook archives a Thread whose TUI closes, unless it still has work.
    s.run("regent attach reviewer-2", quiet=False)
    pane = Pane(s, "reviewer-2")
    pane.expect("Nothing wrong there either.")
    pane.type("/exit")
    until(lambda: "reviewer-2" not in s.run("regent list"))
    print("closing its TUI archived reviewer-2")
    local.write_text('default_role = "reviewer"\n' + local.read_text())
    s.run('regent create "Review the last three commits"', quiet=False)
    until(lambda: any(a["name"] == "reviewer-2" for a in s.json("regent list")))


DATES = "Add tests for the date parser in src/dates.ts. Commit them on your branch."
FLAKY, CSV = "Fix the flaky date test.", "Speed up the CSV import."


def handoff(s):
    PLANS[DATES] = [write("src/dates.test.ts", "test\n"), hold("dates"), commit("src", "Test the date parser"),
                    "Added 14 tests in src/dates.test.ts and committed them on general-1. All pass."]
    PLANS[FLAKY] = [hold("flaky"), "Fixed the flaky test."]
    PLANS[CSV] = [hold("csv"), "The import is faster."]
    PLANS["Cover leap years"] = [write("src/leap.test.ts", "test\n"), commit("src", "Cover leap years"), "Covered leap years."]
    PLANS["Port the parser to COBOL"] = [tool("mcp__regent__regent_fail", reason="There is no COBOL compiler here."), "Gave up."]
    PLANS["Remove the old build"] = [tool("Bash", command="rm -rf build", description="Remove the old build"), "Removed."]
    s.run("regent init --model sonnet --yes --no-plugin")
    trust(s)
    config = s.root / ".config/regent"
    (config / "config.toml").write_text(f'[hooks.post-attention]\nlog = ["/bin/sh", "-c", "cat >> {s.root}/alerts"]\n')
    s.guide("regent roles")
    text = f'regent create --isolation isolated "{DATES}"'
    assert text in s.doc
    t = Terminal(s, text)
    print("    " + (t.wait(), t.text)[1].strip())
    t.close()
    a = s.show("general-1")
    tree = Path(a["dir"])
    assert tree.name == "demo.general-1" and s.run("git branch --show-current", cwd=tree) == "general-1", tree
    trust(s, tree)
    until(lambda: (tree / "src/dates.test.ts").exists(), 40)
    t = Terminal(s, "regent peek general-1")
    t.expect("Write")
    s.guide("regent requests")
    from terminal import Tui
    with Tui(cwd=s.demo, executable=s.root / "bin/regent", variables=s.env) as ui:
        ui.expect("general-1")
        ui.expect("Add tests for the date parser")
        print("    regent tui\n    " + "\n    ".join(line for line in ui.lines if line.strip()))
    t.close()     # Close the terminal: the child goes on.
    gates["dates"].set()
    until(lambda: s.row("general-1")["state"] == "idle", 40)
    assert not (s.demo / "src").exists() and "Test the date parser" in s.run("git log --oneline general-1")
    assert "Added 14 tests" in s.guide("regent inbox")
    s.guide("regent inbox")
    # Several tasks: one batch, and by default one Message once both have ended.
    out = s.guide(f'regent create --isolation isolated "{FLAKY}" "{CSV}"')
    batch = out.split()[0]
    s.guide("regent requests <batch>", {"<batch>": batch})
    gates["flaky"].set()
    until(lambda: s.row("general-2")["state"] == "idle", 40)
    early = s.run("regent inbox", quiet=False)
    gates["csv"].set()
    until(lambda: s.row("general-3")["state"] == "idle", 40)
    late = s.guide("regent inbox")
    assert early == "Your inbox is empty." and "Fixed the flaky" in late and "import is faster" in late
    gates["csv"].clear()
    s.changed("Add `--wake each` to get each Reply as it comes", f'regent create --wake each "{FLAKY}" "{CSV}"', "the flag on the same command")
    until(lambda: s.row("general-4")["state"] == "idle", 40)
    assert "Fixed the flaky" in s.run("regent inbox", quiet=False)
    gates["csv"].set()
    until(lambda: s.row("general-5")["state"] == "idle", 40)
    assert "import is faster" in s.run("regent inbox")
    (s.demo / "targets.json").write_text(json.dumps([dict(task=FLAKY, name="one", overrides=dict(effort="low")),
                                                     dict(task=CSV, name="two", isolation="isolated")]))
    s.guide("--targets <file>", {"--targets <file>": "regent create --targets targets.json"})
    until(lambda: s.row("one")["state"] == s.row("two")["state"] == "idle", 40)
    assert s.show("one")["effort"] == "low" and s.show("two")["dir"] != str(s.demo)
    s.run("regent inbox")
    # A child that cannot finish, and one that needs you.
    s.run('regent create "Port the parser to COBOL"', quiet=False)
    until(lambda: s.row("general-6")["state"] == "idle" and s.attention("message"), 40)
    assert "no COBOL compiler" in s.run("regent inbox", quiet=False)
    s.run('regent create --permission-mode manual "Remove the old build"', quiet=False)
    item = until(lambda: s.attention("approval"), 40)[0]
    log = until(lambda: [json.loads(line) for line in (s.root / "alerts").read_text().splitlines() if '"approval"' in line])
    print("post-attention hook got", log[0]["event"], log[0]["hook"], log[0]["attention"]["kind"], log[0]["attention"]["summary"])
    s.run(f"regent approve {item['action']}")
    until(lambda: s.row("general-7")["state"] == "idle", 40)
    s.run("regent inbox")
    # From a script.
    gates["csv"].clear()
    was = f"""batch=$(regent create --json "{FLAKY}" "{CSV}" | jq -r .batchId)
regent wait "$batch" --timeout 2h"""
    s.changed(was, was.replace("batchId", "batch").replace("2h", "3s"), "the JSON key is `batch`; a short timeout to see exit 2", code=2)
    gates["csv"].set()
    s.changed(was, was.replace("batchId", "batch"), "the JSON key is `batch`")
    s.guide('regent send general-1 "<text>"', {"<text>": "Cover leap years"})
    until(lambda: "Cover leap years" in s.run("git log --oneline general-1") and s.row("general-1")["state"] == "idle", 40)
    assert DATES in json.dumps(next(r for k, r, _ in reversed(seen) if k == "Cover leap years"))
    s.guide("regent attach general-1")
    pane = Pane(s, "general-1")
    pane.expect("Covered leap years.")
    pane.type("/exit")
    until(lambda: s.row("general-1")["mode"] == "headless")
    s.run("git merge -q general-1")
    s.guide("regent archive general-1")
    until(lambda: not tree.exists())
    print("archive removed the merged workspace")
    tree = Path(s.show("general-2")["dir"])
    (tree / "notes").write_text("unsaved\n")
    s.run("regent archive general-2", quiet=False)
    assert (tree / "notes").exists() and s.attention("workspace")
    s.run("regent inbox", quiet=False)


ZOD = "Validate the settings with zod"
EXPORT = "Export the archive table"
ANSWER = "No. Only rows that are live today."
VALIDATOR = "Use the validator we already have in src/validate.ts"


def fault(status, kind, message, **headers):
    return dict(status=status, error=dict(type=kind, message=message), headers={k.replace("_", "-"): v for k, v in headers.items()})


def spent(cwd):
    """A subscription's own answer at its limit, which names the reset."""
    claim = "anthropic_ratelimit_unified_"
    return fault(429, "rate_limit_error", "This request would exceed your account's rate limit.", **{
        claim + "status": "rejected", claim + "reset": str(int(time.time()) + 4), claim + "representative_claim": "five_hour"})


def triage(s):
    add = tool("Bash", command="touch zod-added", description="Add zod")
    PLANS[ZOD] = [add, "Added zod."]
    PLANS["Validate it again"] = [add, "Checked again."]
    PLANS["Validate the profile"] = [add, "Used src/validate.ts."]
    PLANS[EXPORT] = [tool("mcp__regent__regent_ask", question="Should the export include archived rows?"), "I asked."]
    PLANS[ANSWER] = ["Exported the live rows."]
    PLANS["Yes, all of them"] = ["Exported every row."]
    PLANS["Add tests for the date parser"] = ["Added 12 cases; all pass."]
    PLANS["Draft the release notes"] = [write("NOTES.md", "draft\n"), "Drafted, not committed."]
    PLANS["Tell general-1 twice"] = [tool("mcp__regent__regent_send", to="general-1", body="first note"),
                                     tool("mcp__regent__regent_send", to="general-1", body="second note"), "Told it."]
    PLANS["first note"] = PLANS["second note"] = PLANS["Carry on"] = ["Noted."]
    PLANS["Think for a long time"] = [hold("quiet"), "Thought."]
    PLANS["Use the missing model"] = [fault(404, "not_found_error", "model: claude-fixture-gone")]
    PLANS["Spend the credits"] = [fault(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API.")]
    PLANS["Hit the limit"] = ["Carried on after the limit."]
    s.run("regent init --model sonnet --yes --no-plugin")
    trust(s)
    settings = s.root / ".config/regent/config.toml"

    def idle(name, seconds=40):
        until(lambda: s.row(name)["state"] == "idle", seconds)
    s.run('regent create "Add tests for the date parser"')
    s.run(f'regent create --permission-mode manual "{ZOD}"')
    s.run(f'regent create "{EXPORT}"')
    s.run('regent create --isolation isolated "Draft the release notes"')
    idle("general-1"), idle("general-4")
    until(lambda: s.attention("approval") and s.attention("question"), 40)
    draft = s.show("general-4")["id"]
    s.run("regent archive general-4")
    until(lambda: s.attention("workspace"))
    s.run("regent daemon restart")      # An approval survives it here.
    out = s.guide("regent inbox")
    kinds = [i["kind"] for i in s.json("regent _inbox")["items"] if not i["resolved"]]
    print("order:", kinds)
    assert kinds[:2] == ["approval", "question"] and kinds[-1] == "workspace", kinds
    assert "Added 12 cases" in out and "archived rows" in out
    assert "Added 12 cases" not in s.run("regent inbox")

    def approval(name):
        return until(lambda: s.show(name)["approvals"], 40)[0]["id"]
    assert not (s.demo / "zod-added").exists()
    s.guide("regent approve 3f9c2a1b", {"3f9c2a1b": approval("general-2")})
    idle("general-2")
    assert (s.demo / "zod-added").exists()
    s.run('regent send general-2 "Validate the profile"')
    s.guide(f'regent deny 3f9c2a1b "{VALIDATOR}"', {"3f9c2a1b": approval("general-2")})
    idle("general-2")
    assert VALIDATOR in json.dumps(seen[-1][1]["messages"]), "the reason did not reach the agent"
    s.run('regent send general-2 "Validate it again"')
    s.changed("Add `--session` to `approve`", f"regent approve {approval('general-2')} --session", "this run's id")
    idle("general-2")
    s.run('regent send general-2 "Validate it again"')
    until(lambda: s.row("general-2")["state"] == "idle" and sum(k == "Validate it again" for k, *_ in seen) >= 4, 40)
    print("--session: the same call ran without asking")

    question = s.attention("question")[0]["action"]
    s.guide(f'regent answer question-… "{ANSWER}"', {"question-…": question})
    until(lambda: "Exported the live rows." in s.run("regent inbox"), 40)
    s.run(f'regent answer {question} "Too late"', code=1, quiet=False)
    s.run(f'regent create "{EXPORT}"')
    until(lambda: s.attention("question"), 40)
    from terminal import Tui
    with Tui(cwd=s.demo, executable=s.root / "bin/regent", variables=s.env) as ui:
        ui.expect("general-4")
        ui.send("n", "Export the archive table")
        ui.send("\r", "archived rows")
        print("    regent tui, chat\n    " + "\n    ".join(line for line in ui.lines if line.strip()))
        ui.send("Yes, all of them")
        ui.expect("Yes, all of them")
        ui.send("\r", "Exported every row.")
        ui.send("\x1b", "Fleet")
        ui.send("o")
        pane = Pane(s, "general-4")
        pane.expect("Exported every row.")
        pane.type("/exit")
        until(lambda: s.row("general-4")["mode"] == "headless")
    s.run("regent attach general-3 --dry-run")
    s.guide("regent attach general-3")
    pane = Pane(s, "general-3")
    pane.expect("Exported the live rows.")
    pane.type("/exit")
    until(lambda: s.row("general-3")["mode"] == "headless")

    # The table under "Resolve what's left".
    def item(kind, seconds=40):
        found = until(lambda: s.attention(kind), seconds)[0]
        print(f"[{kind}] {s.run('regent inbox')}".replace(str(s.root), "~"))
        return found

    def clear(kind, seconds=40):
        until(lambda: not s.attention(kind), seconds)
        print(f"[{kind}] cleared")
    s.changed("regent workspace rm <thread>", f"regent workspace rm {draft}", "an archived Thread goes by id, as on main. Refused: it holds an uncommitted file", code=None)
    s.changed("regent workspace rm 8d1e… --force", f"regent workspace rm {draft} --force", "the Thread's id")
    clear("workspace")
    s.run("regent set general-1 --wake-budget 1")
    s.run('regent create "Tell general-1 twice"')
    item("budget")
    assert "second note" in s.guide("regent show <thread>", {"<thread>": "general-1"})
    s.guide("regent budget <thread> --reset", {"<thread>": "general-1"})
    clear("budget")
    settings.write_text("turn_silent_after_seconds = 2\n")
    s.run('regent send general-1 "Think for a long time" --ask')
    item("turn-silent")
    s.guide("regent peek <thread>", {"<thread>": "general-1 --once --limit 3"})
    s.guide("regent stop <thread>", {"<thread>": "general-1"})
    gates["quiet"].set()
    clear("turn-silent")
    settings.write_text("request_attention_after_seconds = 2\n")
    s.run(f'regent send general-1 "{EXPORT}" --ask')
    stalled = item("request-stalled")
    assert stalled["thread"] == s.show("general-1")["id"]
    s.run(f'regent answer {s.attention("question")[0]["action"]} "{ANSWER}"')
    clear("request-stalled")
    idle("general-1")
    settings.write_text('[layouts]\ntab = ["/usr/bin/false"]\n')
    s.run("regent attach general-1", code=1, quiet=False)
    item("attach")
    settings.write_text("")
    s.guide("regent attach <thread>", {"<thread>": "general-1"})
    clear("attach")
    s.run("regent detach general-1")
    until(lambda: s.row("general-1")["mode"] == "headless")
    s.run('regent send general-1 "Use the missing model"')
    item("turn-failed")
    s.guide("regent send <thread> <text>", {"<thread>": "general-1", "<text>": '"Carry on"'})
    clear("turn-failed")
    s.run('regent send general-1 "Spend the credits"')
    item("account-blocked")
    s.run('regent send general-1 "Carry on"')
    clear("account-blocked")
    settings.write_text("usage_limit_fallback_seconds = 2\n")
    limited = PLANS["Hit the limit"]
    PLANS["Hit the limit"] = [fault(429, "rate_limit_error", "Monthly usage limit reached")]
    s.run('regent send general-1 "Hit the limit" --ask')
    item("usage-limit")
    PLANS["Hit the limit"] = limited
    clear("usage-limit", 90)
    until(lambda: "Carried on after the limit." in s.run("regent inbox"), 40)
    idle("general-1")
    # Claude reads an account's reset only with a login, so this Thread has a made-up one. No proxy
    # listens where it points, so the token can go nowhere but to the scripted model.
    PLANS["Hit it after every reset"] = [spent]
    roles = s.root / ".config/regent/roles"
    roles.mkdir(exist_ok=True)
    (roles / "member.toml").write_text('[launch.env]\nANTHROPIC_API_KEY = ""\nCLAUDE_CODE_OAUTH_TOKEN = "scratch-only"\n'
                                       'HTTPS_PROXY = "http://127.0.0.1:9"\nHTTP_PROXY = "http://127.0.0.1:9"\nNO_PROXY = "127.0.0.1"\n')
    s.run('regent create --role member "Hit it after every reset"')
    item("usage-limit-loop", 90)
    member = s.show("member-1")
    assert member["stopped"] and sum(k == "Hit it after every reset" for k, *_ in seen) == 4, member["stop_reason"]
    s.guide("regent send <thread> <text>", {"<thread>": "member-1", "<text>": '"Carry on"'})
    clear("usage-limit-loop"), clear("usage-limit")
    idle("member-1")
    cut = s.json(f'regent create --permission-mode manual "{ZOD}"')["name"]
    old = approval(cut)
    os.kill(s.show(cut)["host"], signal.SIGKILL)    # this run's own host, by the pid its daemon recorded
    item("approval-expired")
    s.run(f"regent approve {old}", code=1, quiet=False)
    PLANS["Continue where you left off"] = PLANS[ZOD]
    s.guide("regent send <thread> <text>", {"<thread>": cut, "<text>": '"Carry on"'})
    clear("approval-expired")
    s.run(f"regent approve {approval(cut)}", quiet=False)     # the cut turn goes on and asks again
    idle(cut)
    s.run("regent inbox")
    assert s.guide("regent inbox") == "Your inbox is empty."


def walk(name):
    PLANS.clear(), gates.clear(), seen.clear()
    with live.scratch("claude") as (_, project, env):
        shell = Shell(env, project.parent)
        shell.untooled = live.http.server.ThreadingHTTPServer.untooled = []
        shell.doc = pinned(GUIDES[name] + ".md")
        print(f"\n===== {GUIDES[name]}", flush=True)
        try:
            globals()[name](shell)
        except BaseException:
            for a in shell.json("regent list --all"):
                full = shell.show(a["name"])
                print({k: full[k] for k in ("name", "busy", "begun", "turn", "attached", "waiter", "trouble", "idle_wake", "approvals")})
                print(shell.run(f"regent history {a['name']} --limit 40"))
                if full["attached"] and full["block"]:
                    print(Pane(shell, a["name"]).text)
            for k, request, tui in seen[-4:]:
                print(k, "TUI" if tui else "SDK", json.dumps(request["messages"][-1])[-700:])
            for request in shell.untooled[-3:]:
                print("no tools:", json.dumps(request)[:900])
            raise
        finally:
            for gate in gates.values():
                gate.set()
    print(f"PASSED {GUIDES[name]}", counts, flush=True)


if __name__ == "__main__":
    live.Model = Model
    for each in chosen or GUIDES:
        walk(each)
