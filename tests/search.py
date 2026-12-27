"""Chat's @ searches: what each one runs with, and that none outlives its use."""
import json
import os
from pathlib import Path
import shutil
import signal
from scratch import config, home, read, repo, run, until
from terminal import Tui

# Only what the scenario needs is passed on: a store that a failed run leaves
# behind must hold none of the caller's secrets.
KEEP = {"R", "HOME", "PATH", "SHELL", "TMPDIR", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "USER", "LOGNAME",
        "REGENT_HOME", "REGENT_CONFIG_DIR", "REGENT_CLAUDE_SDK", "REGENT_DAEMON_IDLE_SECONDS",
        "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
        "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR",
        "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT"}
for name in set(os.environ) - KEEP:
    del os.environ[name]
# It reaches the harness as a secret of the caller's would, and no file.
canary = os.environ["SEARCH_CANARY"] = "canary-" + os.urandom(16).hex()

seen = home / "seen"
hold = home / "hold-skills"
hold_git = home / "hold-git"
slow_git = home / "slow-git"
bins = home / "bin"
role = home / "role-bin"
for d in (bins, role):
    d.mkdir()


def program(path, text):
    path.write_text("#!/usr/bin/env python3\n" + text)
    path.chmod(0o700)


# It lists one skill, once the scenario lets it, and has a child that ignores
# the end of its input, as a harness's own servers can.
fake = f"""import json, os, pathlib, subprocess, sys, time
child = subprocess.Popen(["/bin/sleep", "60"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
row = dict(name="pi", bin=sys.argv[0], pids=[os.getpid(), child.pid], args=sys.argv[1:], cwd=os.getcwd(),
           # Never whole: it holds whatever secrets the caller has.
           env={{k: v if k == "ROLE_ONLY" else "" for k, v in os.environ.items() if k == "ROLE_ONLY" or k.startswith("REGENT_")}})
row["canary"] = "SEARCH_CANARY" in os.environ
try:
    os.close(os.open("/dev/tty", os.O_RDWR))
    row["tty"] = True
except OSError:
    row["tty"] = False
with open({str(seen)!r}, "a") as out: out.write(json.dumps(row) + "\\n")
for line in sys.stdin:
    ask = json.loads(line)
    while pathlib.Path({str(hold)!r}).exists(): time.sleep(.02)
    child.kill(); child.wait()
    skill = dict(name="skill:alpha-skill", source="skill", description="Does alpha")
    print(json.dumps(dict(type="response", id=ask["id"], success=True, data=dict(commands=[skill]))), flush=True)
"""
program(role / "pi", fake)
program(bins / "pi", fake)
program(bins / "git", f"""import json, os, pathlib, sys, time
if pathlib.Path({str(hold_git)!r}).exists():
    with open({str(seen)!r}, "a") as out: out.write(json.dumps(dict(name="git", pids=[os.getpid()])) + "\\n")
    time.sleep(60)
if pathlib.Path({str(slow_git)!r}).exists():
    time.sleep(.1)
os.execv({shutil.which("git")!r}, ["git", *sys.argv[1:]])
""")


def launches(name):
    rows = [json.loads(line) for line in seen.read_text().splitlines()] if seen.exists() else []
    return [r for r in rows if r["name"] == name]


def gone(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


def ended(row):
    until(lambda: all(gone(pid) for pid in row["pids"]), 4)


def find(actor=None, **job):
    return json.loads(run("_find", actor=actor, data=json.dumps(job)))


project = repo(home / "project")
(project / "beta-file").write_text("")
(project / "better-one").write_text("")
(project / "other").mkdir()
run("project", "add", str(project))
(config / "roles").mkdir(exist_ok=True)
(config / "roles/find.toml").write_text(
    f"harness='pi'\n[launch]\nargs=['--first']\n[launch.env]\nPATH={str(role)!r}\nROLE_ONLY='1'\n")
one = read("new", "first", "--role", "find", cwd=project)
two = read("new", "second", "-H", "none", cwd=project)
work = str(project.resolve())
place = next(t["dir"] for t in read("list", cwd=project) if t["id"] == one["id"])

# The Thread's workspace, the arguments it was created with, its role's
# environment as it is now, and none of Regent's identity.
(config / "roles/find.toml").write_text((config / "roles/find.toml").read_text().replace("--first", "--edited").replace("='1'", "='2'"))
job = dict(kind="skills", thread=one["id"], harness="pi", dir=place, query="")
got = find(**job)
assert got["error"] == "" and [(h["item"]["target"], h["item"]["harness"], h["about"]) for h in got["items"]] == [
    ("alpha-skill", "pi", "Does alpha")], got
ran = launches("pi")[-1]
assert Path(ran["bin"]).parent == role and "--first" in ran["args"] and "--edited" not in ran["args"], ran["args"]
assert os.path.realpath(ran["cwd"]) == work and ran["env"]["ROLE_ONLY"] == "2"
assert {k for k in ran["env"] if k.startswith("REGENT_")} == {"REGENT_HOME", "REGENT_CONFIG_DIR"}
ended(ran)
n = len(launches("pi"))
got = find(actor=two["id"], **job)
assert "human" in got["error"], got
assert "changed" in find(**{**job, "dir": str(home)})["error"]
assert "no list" in find(**{**job, "thread": two["id"], "harness": "none"})["error"]
assert len(launches("pi")) == n
paths = dict(kind="paths", thread=one["id"], harness="pi", dir=work, query="beta")
assert [h["item"]["target"] for h in find(**paths)["items"]] == ["beta-file"]
assert find(**{**paths, "dir": str(home / "missing")})["error"]


def open_chat(t, name="first"):
    t.expect("second")
    if name == "second":
        t.send("j")
    t.send("C", "Message")


def rows(t):
    """The picker's, without the composer under them."""
    return "\n".join(t.lines[:-3])


def leave_chat(t):
    if "Esc close" in t.text:
        t.send("\x1b")
        t.check(lambda t: "Esc close" not in t.text)
    t.send("\x1b", "Fleet")


path = dict(PATH=f"{bins}:{os.environ['PATH']}")
with Tui(cwd=project, **path) as t:
    # Paths and typing do not wait for a slow harness.
    hold.touch()
    open_chat(t)
    t.send("@", "beta-file")
    until(lambda: len(launches("pi")) == n + 1)
    slow = launches("pi")[-1]
    assert not slow["tty"] and "alpha-skill" not in t.text
    t.send("alp", "@alp")
    # The list a closed picker was waiting for is there for the next @.
    t.send("\x7f\x7f\x7f\x7f")
    t.check(lambda t: "@" not in t.lines[-3])
    hold.unlink()
    ended(slow)
    t.send("@", "alpha-skill")
    assert len(launches("pi")) == n + 1

    # A list is for the launch settings it was read with. An edit to the role's
    # environment asks again at the next @, well inside the time a list is kept.
    # One to its arguments is for new Threads, so this one's list still holds.
    toml = config / "roles/find.toml"
    for old, new, asks in (("--edited", "--later", 0), ("ROLE_ONLY='2'", "ROLE_ONLY='3'", 1), ("", "", 0)):
        before = len(launches("pi"))
        toml.write_text(toml.read_text().replace(old, new))
        t.send("\x7f")
        t.check(lambda t: "@" not in t.lines[-3])
        t.send("@", "alpha-skill")
        assert len(launches("pi")) == before + asks, (old, new)
    ran = launches("pi")[-1]
    assert "--first" in ran["args"] and "--later" not in ran["args"] and ran["env"]["ROLE_ONLY"] == "3"

    # Only the query on screen is searched, and an answer for an old one never shows.
    # The last one's git is done once its paths show.
    t.expect("beta-file")
    hold_git.touch()
    t.send("b")
    until(lambda: len(launches("git")) == 1)
    t.send("e")
    until(lambda: len(launches("git")) == 2)
    ended(launches("git")[0])
    hold_git.unlink()
    t.send("t", "beta-file")
    ended(launches("git")[1])
    t.send("\x1b")
    t.check(lambda t: "Esc close" not in t.text)

    # Typing faster than a search answers, with an Enter that comes too soon.
    # What it inserts is always for the whole query, never for the start of it.
    slow_git.touch()
    for name, other in [("beta-file", "better-one"), ("better-one", "beta-file")] * 3:
        t.send("\x15")
        t.check(lambda t: "@" not in t.lines[-3])
        for ch in "@" + name[:6]:
            t.send(ch)
            t.pump(.02)
        t.send("\r")
        t.check(lambda t: "Esc close" not in t.text or (name in rows(t) and other not in rows(t)))
        if "Esc close" in t.text:
            t.send("\r")
        t.check(lambda t: "Esc close" not in t.text)
        assert f"@{name}" in "\n".join(t.lines[-4:]) and other not in t.text, t.text
    slow_git.unlink()
    t.send("\x15")
    leave_chat(t)

# Leaving the Chat, quitting and a hangup each end a search with all it started.
for leave in ("chat", "quit", signal.SIGHUP, signal.SIGTERM):
    hold.touch()
    hold_git.touch()
    n, g = len(launches("pi")), len(launches("git"))
    with Tui(cwd=project, **path) as t:
        open_chat(t)
        t.send("@", "Esc close")
        until(lambda: len(launches("pi")) == n + 1 and len(launches("git")) == g + 1)
        if leave == "chat" or leave == "quit":
            leave_chat(t)
        else:
            t.app.send_signal(leave)
            t.app.wait(5)
        ended(launches("pi")[-1])
        ended(launches("git")[-1])
        if leave != "chat" and leave != "quit":
            t.app.returncode = 0
    hold.unlink()
    hold_git.unlink()

# A failure is told once, is not kept, and the next @ asks again.
(role / "pi").rename(role / "away")
program(role / "pi", "raise SystemExit(3)\n")
with Tui(cwd=project, **path) as t:
    open_chat(t)
    t.send("@", "beta-file")
    t.pump(1)
    (role / "pi").unlink()
    (role / "away").rename(role / "pi")
    n = len(launches("pi"))
    t.pump(1)
    assert len(launches("pi")) == n
    t.send("\x7f")
    t.check(lambda t: "@" not in t.lines[-3])
    t.send("@", "alpha-skill")
    assert len(launches("pi")) == n + 1
    leave_chat(t)

assert all(row["canary"] for row in launches("pi"))
kept = [f for f in home.parent.rglob("*") if f.is_file() and canary.encode() in f.read_bytes()]
assert not kept, kept
