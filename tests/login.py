"""The daemon's PATH from real and broken login shells. Each case has a daemon of its own, side by side."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import shutil
from scratch import home, run

root = Path(os.environ["HOME"])
assert root.parent == home.parent
OWN = f"{os.environ['PATH']}:/daemon/only"


def case(name, shell, files, expected, logged, diff="old", **env):
    profile = root / name
    profile.mkdir()
    state = home.parent / f"{home.name}-{name}"
    state.mkdir(mode=0o700)
    for path, text in files.items():
        (profile / path).parent.mkdir(exist_ok=True)
        (profile / path).write_text(text)
        (profile / path).chmod(0o700)
    env = dict(env, HOME=str(profile), REGENT_HOME=str(state), REGENT_CONFIG_DIR=str(state / "config"), PATH=OWN,
               ZDOTDIR=str(profile), XDG_CONFIG_HOME=str(profile), BASH_ENV="", ENV="", __MISE_DIFF="old",
               SHELL=shell.replace("PROFILE", str(profile)))
    try:
        run("new", "up", "--", "/bin/sh", "-c", 'echo "$PATH|$__MISE_DIFF"', env=env, timeout=30)
        path, found = run("send", "up", "go", "--wait", env=env).split("|")
        log = (state / "logs/regent.log").read_text()
        assert found == diff, (name, found)
        assert path.split(":")[:len(expected)] == expected, (name, path[:300])
        entries = path.split(":")
        assert entries[-1] == "/daemon/only", (name, path)
        assert (path == OWN) == ("keeps the PATH" in log), (name, path)
        assert path == OWN or len(entries) == len(set(entries)), (name, path)
        assert logged in log, (name, log[-600:])
    finally:
        run("daemon", "stop", env=env)
    return name


def script(body):
    return {"sh": f"#!/bin/sh\n{body}\nexec /bin/sh -c \"$2\"\n"}


own = OWN.split(":")[:1]
trap = "trap 'printf \"%s\\n\" \"$BASH_COMMAND\"' DEBUG\n"
export = "echo Welcome back\nexport PATH=/from/profile:$PATH __MISE_DIFF=diff\n"
cases = [
    ("zsh", "/bin/zsh", {".zshrc": export + "preexec() { print -r -- $1 }\n"}, ["/from/profile"], "PATH from /bin/zsh", "diff"),
    ("bash", "/bin/bash", {".bash_profile": export + trap}, ["/from/profile"], "PATH from /bin/bash", "diff"),
    ("bare", "PROFILE/sh", script("export PATH=/login/only"), ["/login/only", *own], "PATH from"),
    ("slow", "PROFILE/sh", script("trap '' TERM\nexec sleep 20"), own, "timed out"),
    ("broken", "PROFILE/sh", script("echo broken profile >&2\nexit 3"), own, "broken profile"),
    ("silent", "/usr/bin/true", {}, own, "printed no PATH"),
    ("missing", "PROFILE/none", {}, own, "The daemon keeps the PATH it started with"),
    ("account", " ", {}, [], "login shell: "),
]
if shutil.which("fish"):
    cases.append(("fish", shutil.which("fish"), {"fish/config.fish": "set -gx PATH /from/profile $PATH\n"},
                  ["/from/profile"], "PATH from"))
cases = [c for c in cases if not c[1].startswith("/") or Path(c[1]).exists()]
with ThreadPoolExecutor(4) as pool:
    print(*pool.map(lambda c: case(*c), cases))
