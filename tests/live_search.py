"""Type @ in Chat and find a real harness's skill beside the workspace's files.

    REGENT_CLAUDE_SDK=PATH/sdk.mjs python3 tests/live_search.py [claude pi codex opencode]

No model runs, and leaving the Chat early ends the harness that was asked.
"""
from concurrent.futures import ProcessPoolExecutor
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


def check(harness):
    with live.scratch(harness) as (regent, project, env):
        skill = project.parent / PLACES[harness] / "regent-probe"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("---\nname: regent-probe\ndescription: Probe the picker\n---\nSay nothing.\n")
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
        # A second search, left once the harness itself is up.
        with chat() as t:
            t.send("@", "Esc close")

            def started():
                rows = processes()
                for pid, parent, _, command in rows:
                    if parent == t.app.pid and command.endswith("_find"):
                        members = [r for r in rows if r[2] == pid]
                        if len(members) > 1:
                            return pid
            group = live.until(started, 20)
            groups.append(group)
            t.send("\x1b")
            t.check(lambda t: "Esc close" not in t.text)
            t.send("\x1b", "Fleet")
            live.until(lambda: not [r for r in processes() if r[2] == group], 10)
        assert not [r for r in processes() if r[2] in groups]
        assert not live.trace, live.trace
    return f"{harness}: paths {paths:.1f}s, skills {took:.1f}s, no model call, no process left"


if __name__ == "__main__":
    names = sys.argv[1:] or list(PLACES)
    sys.argv[1:] = []
    failed = False
    with ProcessPoolExecutor(2) as pool:
        for name, task in [(n, pool.submit(check, n)) for n in names]:
            try:
                print(task.result(), flush=True)
            except Exception as error:
                failed = True
                print(f"{name}: FAILED", repr(error)[:3000], flush=True)
    sys.exit(failed)
