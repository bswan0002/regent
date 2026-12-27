"""Role, login and inherited PATH; the viewer supplies terminal variables only."""
import os
from pathlib import Path
from scratch import config, home, run

profile = Path(os.environ["HOME"])
assert profile.parent == home.parent
login = profile / "login"
role = profile / "role"
pane = profile / "pane"
for directory in (login, role, pane):
    directory.mkdir()
    probe = directory / "launch-probe"
    probe.write_text("#!/bin/sh\nexit 0\n")
    probe.chmod(0o700)
roles = config / "roles"
roles.mkdir(parents=True, exist_ok=True)
(roles / "runner.toml").write_text(f"[launch.env]\nPATH = '{role}'\n")
run("new", "pilot", env=dict(NO_COLOR="1", TMUX_PANE="%1", REX_BLOCK="old", __MISE_DIFF="old"))
check = 'sh: printf "%s\\n" "$(command -v launch-probe)" "${REX_BLOCK:-missing}" "${TMUX_PANE:-missing}" "$__MISE_DIFF"'
assert run("send", "pilot", "--wait", check).splitlines() == [str(login / "launch-probe"), "missing", "missing", "scratch"]
run("new", "crew", "--role", "runner")
assert run("send", "crew", "--wait", check).splitlines()[0] == str(role / "launch-probe")
(home / "launch-check").touch()
os.environ.pop("NO_COLOR", None)
run("attach", "pilot", "--here", env=dict(PATH=f"{pane}:{os.environ['PATH']}", TERM="xterm-256color",
                                           TMUX_PANE="own", REX_BLOCK="pane"))
assert (home / "launch-result").read_text().splitlines() == [
    str(login / "launch-probe"), "xterm-256color", "missing", "pane", "own", "scratch",
]
