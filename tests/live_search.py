"""Type @ in Chat and find a real harness's skill beside the workspace's files.

    REGENT_CLAUDE_SDK=PATH/sdk.mjs python3 tests/live_search.py [claude pi codex opencode]

No model runs, and leaving the Chat early ends the harness that was asked. pi and
Codex are also asked through `regent _find` for what only a real one can show.
Claude and OpenCode have live_skills_claude.py and live_skills_opencode.py.
"""
from concurrent.futures import ProcessPoolExecutor
import json
from pathlib import Path
import subprocess
import sys
import time
import live
from terminal import Tui

# Where each one reads skills in this fixture, from its root.
PLACES = dict(claude="project/.claude/skills", pi="pi/skills", codex="project/.agents/skills", opencode="project/.opencode/skills")


def processes():
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,command="], text=True).splitlines()
    return [(int(a), int(b), int(c), d) for a, b, c, d in (r.split(None, 3) for r in rows)]


def skill(folder, name, about):
    (folder / name).mkdir(parents=True)
    (folder / name / "SKILL.md").write_text(f"---\nname: {name}\ndescription: {about}\n---\nSay nothing.\n")
    return str(folder / name / "SKILL.md")


def find(regent, project, env, name):
    """One search as the TUI starts it. Nothing it started may be left."""
    row = json.loads(regent("show", name))
    job = dict(kind="skills", thread=row["id"], harness=row["harness"], dir=str(project))
    child = subprocess.Popen([live.REGENT, "_find"], cwd=project, env=env, text=True, start_new_session=True,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    out, err = child.communicate(json.dumps(job), timeout=45)
    assert child.returncode == 0, err
    live.until(lambda: not [r for r in processes() if r[2] == child.pid], 5)
    reply = json.loads(out)
    return [(h["item"]["target"], h["item"]["path"], h["about"]) for h in reply["items"]], reply["error"]


def role(root, args):
    folder = root / "settings/roles"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "find.toml").write_text(f"[launch]\nargs = {json.dumps(args)}\n")


def pi():
    with live.scratch("pi") as (regent, project, env):
        root = project.parent
        own = skill(root / "pi/skills", "own", "From the profile")
        extra = skill(root / "elsewhere", "extra", "From the role")
        role(root, ["--skill", str(Path(extra).parent)])
        (root / "pi/prompts").mkdir()
        (root / "pi/prompts/template.md").write_text("Not a skill")
        # A dialog that pi does not wait for is cancelled, and the list still comes.
        (root / "pi/extensions").mkdir()
        ask = root / "pi/extensions/ask.ts"
        ask.write_text('export default (pi) => { pi.on("session_start", (e, ctx) => { ctx.ui.confirm("Fixture", "?"); }); }')
        regent("new", "pilot", "-H", "pi", "--role", "find")
        skills, error = find(regent, project, env, "pilot")
        assert not error and sorted(skills) == [("extra", extra, "From the role"), ("own", own, "From the profile")], (skills, error)
        # pi 1.11.0 reads no input until its startup handlers return. One that
        # waits for a dialog gets no answer: pi exits, or runs into our limit if
        # something keeps it alive. The picker then says "Skills unavailable".
        # A pi that lists its skills here has lifted that, and this can go.
        ask.write_text('export default (pi) => { pi.on("session_start", async (e, ctx) => { await ctx.ui.confirm("Fixture", "?"); }); }')
        skills, error = find(regent, project, env, "pilot")
        assert not skills and error.startswith("pi exited before it listed its skills"), (skills, error)
        assert not list((root / "pi").rglob("*.jsonl")) and not live.trace
    return "pi: role skill, no template, dialog cancelled, startup dialog refused, no session"


def codex():
    with live.scratch("codex") as (regent, project, env):
        root = project.parent
        skill(project / ".agents/skills", "only", "From the project")
        twins = [skill(project / ".agents/skills", "twin", "The project's"), skill(root / "codex/skills", "twin", "The profile's")]
        off = skill(root / "codex/skills", "disabled", "Never listed")
        with (root / "codex/config.toml").open("a") as config:
            config.write(f'[[skills.config]]\npath = {json.dumps(off)}\nenabled = false\n')
        regent("new", "pilot", "-H", "codex")
        skills, error = find(regent, project, env, "pilot")
        names = [s[0] for s in skills]
        assert not error and "disabled" not in names, (names, error)
        assert ("only", "", "From the project") in skills, skills
        assert sorted(s[1:] for s in skills if s[0] == "twin") == sorted(zip(twins, ["The project's", "The profile's"])), skills
        assert not list((root / "codex").rglob("rollout-*")) and not live.trace
    return "codex: disabled skill left out, one name in two files, no session"


def check(harness):
    with live.scratch(harness) as (regent, project, env):
        skill(project.parent / PLACES[harness], "regent-probe", "Probe the picker")
        (project / "regent-prose.txt").write_text("")
        regent("new", "pilot", "-H", harness)

        def chat():
            t = Tui(cwd=project, variables=env, executable=live.REGENT)
            t.expect("pilot", 10)
            t.send("C", "Message")
            return t

        with chat() as t:
            since = time.monotonic()
            t.send("@regent-pro", "regent-prose.txt")
            paths = time.monotonic() - since
            # A path to the skill's own file can be listed too.
            t.check(lambda t: any("@regent-probe " in line and "Probe the picker" in line for line in t.lines), 40)
            took = time.monotonic() - since
            groups = [pid for pid, parent, _, _ in processes() if parent == t.app.pid]
            t.send("\x1b")
            t.check(lambda t: "Esc close" not in t.text)
            t.send("\x1b", "Fleet")
        # Leave once the harness itself is up. A fast one can answer before `ps`
        # sees it, so try again in a new TUI, which has no list yet.
        caught = 0
        for _ in range(12):
            with chat() as t:
                t.send("@")
                end = time.monotonic() + 20
                while not caught and time.monotonic() < end:
                    rows = processes()
                    finders = [pid for pid, parent, _, command in rows if parent == t.app.pid and command.endswith("_find")]
                    caught = next((g for g in finders if len([r for r in rows if r[2] == g and "git" not in r[3].split()[0]]) > 1), 0)
                    t.pump(.01)
                    if "Probe the picker" in t.text:
                        break
                t.check(lambda t: "Esc close" in t.text)
                t.send("\x1b")
                t.check(lambda t: "Esc close" not in t.text)
                t.send("\x1b", "Fleet")
                if caught:
                    groups.append(caught)
                    live.until(lambda: not [r for r in processes() if r[2] == caught], 10)
                    break
        assert caught, "never saw the harness run"
        assert not [r for r in processes() if r[2] in groups]
        assert not live.trace, live.trace
    return f"{harness}: paths {paths:.1f}s, skills {took:.1f}s, no model call, no process left"


if __name__ == "__main__":
    names = sys.argv[1:] or list(PLACES)
    sys.argv[1:] = []
    failed = False
    with ProcessPoolExecutor(2) as pool:
        jobs = [(n, pool.submit(check, n)) for n in names] + [(f.__name__, pool.submit(f)) for f in (pi, codex) if f.__name__ in names]
        for name, task in jobs:
            try:
                print(task.result(), flush=True)
            except Exception as error:
                failed = True
                print(f"{name}: FAILED", repr(error)[:3000], flush=True)
    sys.exit(failed)
