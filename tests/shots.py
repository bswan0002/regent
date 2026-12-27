"""Real screens of a synthetic Fleet, the same on every run. scripts/shots.sh saves them as pictures.
Without SHOTS_OUT this is a test: every scene opens, and a second look at it shows the same frame.
    shots.py [SCENE...] [COLSxROWS...]"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import signal
import socket
import socketserver
import sys
import tempfile
import threading
import time
from scratch import home, read, repo, run, until
from terminal import Tui

# A pattern that the page has when the scene is ready, also on a small screen, the keys that open it, and the arguments of `regent tui`.
SCENES = {
    "fleet-sparse": ("▌.* lead", [], []),
    "fleet": ("▌.* fix-peek-scroll", ["j"] * 4, []),
    "palette": ("Find a Thread", ["\x10"], []),
    "palette-filtered": ("› edit", ["\x10", "edit"], []),
    "inbox": ("▌ ».*lead", ["i"], ["--all"]),
    "chat": ("running", ["\x10", "parser", "\r"], []),
}
sizes = [a for a in sys.argv[1:] if re.fullmatch(r"[1-9]\d*x[1-9]\d*", a)]
names = [a for a in sys.argv[1:] if a not in sizes] or list(SCENES)
if set(names) - set(SCENES):
    raise SystemExit(f"no scene {' or '.join(set(names) - set(SCENES))}. There are: {' '.join(SCENES)}")
sizes = sizes or ["178x16", "80x24"]
out = os.environ.get("SHOTS_OUT")
project, other = repo(home / "regent"), repo(home / "website")


class Still(socketserver.StreamRequestHandler):
    """The daemon as a photograph: at one moment some minutes on, in a home that is always the same.
    What it is asked to record, such as what the user has seen, does not reach it."""
    def handle(self):
        request = self.rfile.readline()
        word = json.loads(request)["words"][0]
        if word in ("seen", "read"):
            self.wfile.write(b"{}\n")
            return
        if word not in ("_fleet", "_native", "history", "show"):
            refused.append(word)
            return
        with socket.socket(socket.AF_UNIX) as daemon:
            daemon.connect((home / "endpoint").read_text() if (home / "endpoint").exists() else str(home / "api.sock"))
            daemon.sendall(request)
            reply = json.loads(daemon.makefile("rb").readline())
        if word == "_fleet" and not reply.get("code"):
            reply["output"] = json.dumps(dict(json.loads(reply["output"]), now=now))
        text = json.dumps(reply)
        # The client opens the transcript that this names. The other paths it only shows.
        if word != "_native":
            text = text.replace(str(home), "/Users/you/Dev")
        self.wfile.write(text.encode() + b"\n")


def look(asked):
    """What a scene shows at a size: its text, and the style of every cell."""
    scene, size = asked
    ready, keys, args = SCENES[scene]
    cols, rows = map(int, size.split("x"))
    with Tui(*args, cols=cols, rows=rows, cwd=project, REGENT_HOME=front.name) as t:
        t.expect("Regent")
        for key in keys:
            t.rest(.3)
            t.send(key)
        t.check(lambda t: re.search(ready, t.text))
        t.rest()
        frame = t.text, t.styles
        if out:
            from picture import draw
            name = Path(out) / f"{scene}-{size}"
            draw(t, f"{name}.png")
            Path(f"{name}.txt").write_text(t.text + "\n")
        # Each scene has its own way out, which other tests cover. This client is killed instead.
        t.close = lambda: None
    return frame


refused = []


def shoot(scenes):
    """Looks at each scene at each size, as the Fleet is now."""
    global now
    # Whole tens of seconds, so that a spinner is always at the same step.
    now = (int(time.time()) // 10 + 1) * 10_000 + 7 * 60_000
    looks = [(scene, size) for scene in scenes for size in sizes]
    # Each look mostly waits, and has a client and a terminal of its own.
    with ThreadPoolExecutor(6) as pool:
        frames = list(pool.map(look, looks))
        if not out:
            for asked, first, again in zip(looks, frames, pool.map(look, looks)):
                assert first == again, (asked, first[0], again[0])
    assert not refused, f"a scene may only look, and one tried to {refused}"


def new(name, *args, **opts):
    return read("new", name, *args, **opts)["id"]


def bash(command, about, **more):
    return dict(tool="Bash", input=dict(command=command, description=about, timeout=400000), **more)


# End in order when terminated, which removes the directory below.
signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
front = tempfile.TemporaryDirectory(dir="/tmp", prefix="regent-shots.")
server = socketserver.ThreadingUnixStreamServer(f"{front.name}/api.sock", Still)
server.daemon_threads = True
threading.Thread(target=server.serve_forever, daemon=True).start()
run("project", "add", str(project), "--name", "regent")
lead = new("lead", "-H", "none", cwd=project)
if "fleet-sparse" in names:
    shoot(["fleet-sparse"])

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
(home / "calls").write_text(json.dumps(steps))
run("send", parser, "The parser drops trailing commas. Find out why and fix it. (scripted fixture)", actor=lead)
until(lambda: sum(e["event"] == "tool" for e in read("history", parser, "--limit", "100")["rows"]) == 7)
# Claude Code would keep a transcript there. An empty line is a whole one with nothing in it.
transcript = Path(json.loads(run("_native", parser))["path"])
assert home in transcript.parents
transcript.parent.mkdir(parents=True, exist_ok=True)
transcript.write_text("\n")
shoot([name for name in names if name != "fleet-sparse"])
(home / "finish-calls").touch()
