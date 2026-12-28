"""Real screens of a synthetic Fleet, the same on every run. scripts/shots.sh makes pictures of them.
With SHOTS_OUT it only saves the frames there, also of a scene that never showed what it should. Without, it is a test: every scene opens, and a second look at it shows the same frame.
    shots.py [SCENE...] [COLSxROWS...]"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import signal
import sys
import time
from frames import Frame, change
from scratch import home, read, recorded, relay, repo, run, still, until
from terminal import Tui

# A pattern that the page has when the scene is ready, also on a small screen, the keys that open it, and the arguments of `regent tui`.
SCENES = {
    "fleet-sparse": ("▌.* lead", [], []),
    "fleet": ("▌.* fix-peek-scroll", ["j"] * 4, []),
    "palette": ("Find a Thread", ["\x10"], []),
    "palette-filtered": ("› edit", ["\x10", "edit"], []),
    "inbox": ("▌ ».*lead", ["i"], ["--all"]),
    "chat": ("running", ["\x10", "parser", "\r"], []),
    # More than fits, in long words and wide ones.
    "fleet-busy": ("▌.* audit-13", ["j" * 22], []),
    "palette-busy": ("Find a Thread", ["\x10"], []),
    "inbox-busy": ("▌ ».*audit-14", ["i", "j" * 9], ["--all"]),
    "chat-busy": ("running", ["\x10", "migration", "\r"], []),
}
sizes = [a for a in sys.argv[1:] if re.fullmatch(r"[1-9]\d*x[1-9]\d*", a)]
names = [a for a in sys.argv[1:] if a not in sizes] or list(SCENES)
if set(names) - set(SCENES):
    raise SystemExit(f"no scene {' or '.join(set(names) - set(SCENES))}. There are: {' '.join(SCENES)}")
sizes = sizes or ["178x16", "80x24", "44x30"]
out = os.environ.get("SHOTS_OUT")
left = set(names)
project, other = repo(home / "regent"), repo(home / "website")


def look(scene, size, now):
    """The frame of a scene at a size and a moment."""
    ready, keys, args = SCENES[scene]
    cols, rows = map(int, size.split("x"))
    missed = False
    with relay(still(now)) as through, Tui(*args, cols=cols, rows=rows, cwd=project, REGENT_HOME=through) as t:
        # Each scene has its own way out, which other tests cover. This client is killed instead.
        t.close = lambda: None
        try:
            t.expect("Regent")
            for key in keys:
                t.rest(.3)
                t.send(key)
            t.check(lambda t: re.search(ready, t.text), what=f"/{ready}/")
            t.rest()
        except AssertionError as error:
            missed = error
    frame = Frame(t.cells, t.styles, dict(scene=scene, keys=keys, args=args, ready=ready, missed=bool(missed)))
    if out:
        frame.save(Path(out) / f"{scene}-{size}.json")
    elif missed:
        raise AssertionError(str(frame), *missed.args)
    return frame


def shoot(*scenes):
    """Looks at those of these scenes that were asked for, at each size, as the Fleet is now. Ends after the last."""
    # Whole tens of seconds, so that a spinner is always at the same step.
    now = (int(time.time()) // 10 + 1) * 10_000 + 7 * 60_000
    looks = [(scene, size, now) for scene in scenes if scene in names for size in sizes]
    # Each look mostly waits, and has a client and a terminal of its own.
    with ThreadPoolExecutor(8) as pool:
        frames = list(pool.map(lambda asked: look(*asked), looks))
        if not out:
            for first, again in zip(frames, pool.map(lambda asked: look(*asked), looks)):
                assert not change(first, again), f"{first}: {change(first, again)}\n{first.text}\n{again.text}"
    left.difference_update(scenes)
    if not left:
        (home / "finish-calls").touch()
        sys.exit()


def new(name, *args, **opts):
    return read("new", name, *args, **opts)["id"]


def bash(command, about, **more):
    return dict(tool="Bash", input=dict(command=command, description=about, timeout=400000), **more)


# End in order when terminated, which removes the relays' directories.
signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
run("project", "add", str(project), "--name", "regent")
lead = new("lead", "-H", "none", cwd=project)
shoot("fleet-sparse")

# One of each state, a tree three deep, and an Inbox with every kind of item.
run("project", "add", str(other), "--name", "website")
design = new("tui-design", "--parent", lead, "-H", "none")
for name in ["tui-research-agents", "tui-research-narrow"]:
    new(name, "--parent", design, "-H", "none")
fix = new("fix-peek-scroll", "--parent", lead)
new("reviewer-1", "--parent", fix, "-H", "none")
parser = new("parser", "--parent", lead)
dots = new("band-dots", "--parent", lead, "-H", "none", "--wake-budget", "1")
style = new("style-pass", "-H", "none", cwd=other)
footer = new("footer-fit", "--parent", style, "-H", "none")
run("pr", "link", design, "https://github.com/example/regent/pull/541")
run("send", design, "The terminal UI looks plain. Propose a redesign.", actor=lead)
run("run", "--timeout", "90m", "--", "sleep", "600", actor=lead)
run("send", dots, "Show the attach state in the band", actor=lead)
run("next", dots)
run("settle", dots, data="ok")
run("send", dots, "Retry it after the merge", actor=lead)
run("send", "human", "Opened #541 for the peek fix. CI is green and the reviewer found nothing that blocks it, "
    "so it is ready for you to merge.", actor=lead)
run("send", "human", "The footer fits at 50 columns now.\n\nBelow 60, the right group wraps onto its own row.", actor=footer)
run("ask", "Should the footer drop the cost below 60 columns, or wrap it onto a second line?", actor=style)
run("send", fix, "Fix #540: peek loses its place on resize. need approval\ncall: "
    + json.dumps(dict(command="npm test -- peek", description="Run the peek tests")), actor=lead)
until(lambda: read("show", fix)["approvals"])

findings = """The parser drops a trailing comma. Two places need a change:

- **`src/parser.ts`** reads one token too far when the list ends, so the loop never sees the closing bracket
  - only for nested lists
- see [the grammar](https://example.org/grammar)

| File | Change | Risk |
|---|---|---|
| src/parser.ts | stop at the closing bracket | low |
| test/parser.test.ts | cover a nested list with a trailing comma | none |
"""
steps = [
    dict(text="I will read the parser and its tests first."),
    dict(tool="Read", input=dict(file_path=str(project / "src/parser.ts"))),
    bash(f"cd {project} && grep -rn trailing src | head -40", "Look for trailing commas"),
    dict(tool="mcp__regent__regent_threads", input={}),
    dict(text=findings),
    bash("npm test -- parser", "Run the parser tests", error=True),
    dict(tool="Edit", input=dict(file_path=str(project / "src/parser.ts"), old_string="a\n", new_string="b\n" * 60)),
    bash(f"python3 - <<'E'\nprint('{'x' * 300}')\nE", "Compare the token streams"),
    bash("npm test -- parser", "Run the parser tests again", open=True),
]


def play(thread, task, steps):
    """Has the scripted Claude take these steps for a task, and stop in the last one."""
    (home / "calls").write_text(json.dumps(steps))
    run("send", thread, f"{task} (scripted fixture)", actor=lead)
    recorded(thread, sum("tool" in step for step in steps))
    # Claude Code would keep a transcript there. An empty line is a whole one with nothing in it.
    transcript = Path(json.loads(run("_native", thread))["path"])
    assert home in transcript.parents
    transcript.parent.mkdir(parents=True, exist_ok=True)
    transcript.write_text("\n")


play(parser, "The parser drops trailing commas. Find out why and fix it.", steps)
shoot("fleet", "palette", "palette-filtered", "inbox", "chat")

# Everything at once, and more of it than fits on any screen.
wide = "解析器在列表结尾处多读了一个标记 " * 6
path = "packages/" + "a-directory-with-a-long-name/" * 6 + "file.ts"
migration = new("migration", "--parent", lead)
play(migration, f"Move every caller to the new parser. {wide}" + "Keep the old one until nothing calls it. " * 8, [
    step for i in range(12) for step in (
        dict(text=f"Step {i}. " + "The caller passes a list that the old parser changed in place, so it needs a copy. " * (i % 4 + 1)),
        bash(f"cd {project} && grep -rn 'old_parse' {path} | sort -u | head -{i}0", f"Look for caller {i} in {path}"),
        dict(tool="Read", input=dict(file_path=str(project / path)), error=i % 5 == 3),
        dict(text=f"{wide}\n\n```ts\nconst parsed = parse({'argument, ' * 20})\n```\n\n1. first\n   - {path}\n2. second"),
    )] + [bash("npm test -- --every --package --there --is", "Run every test " * 12, open=True)])
audits = [f"audit-{i:02}{'-the-callers-of-the-parser' * (i % 3)}" for i in range(30)]
made = read("create", "-H", "none", "--parent", lead, "--targets", "-", data=json.dumps([
    dict(name=name, task=(wide if i % 4 == 1 else "") + f"Check caller {i}. " * (i % 5 + 1)) for i, name in enumerate(audits)]))
for i in range(0, 30, 2):
    run("send", "human", f"Caller {i} is done. {wide if i % 4 else ''}\n\n" + "It takes a copy now, and its tests pass. " * (i + 1),
        actor=made["targets"][i]["id"])
shoot("fleet-busy", "palette-busy", "inbox-busy", "chat-busy")
