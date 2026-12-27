"""Custom layouts, waiting panes and caller identity, without using a real multiplexer."""
import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import sys
import termios
import time

from pathlib import Path
from scratch import cli, config, home, read, run, until

layout = config / "launch"
layout.write_text(f"#!{sys.executable}\n" + """
import os, json, subprocess, sys
from pathlib import Path
request = json.load(sys.stdin)
home = Path(os.environ['REGENT_HOME'])
(home / 'observed').write_text(json.dumps(request))
assert os.environ.get('REX_BLOCK') == (request.get('origin') or {}).get('block')
assert os.getcwd() == request['cwd']
assert os.environ['REGENT_STATE_DIR'] == os.environ['REGENT_HOME']
if len(sys.argv) > 1:
    if sys.argv[1] == 'fail':
        print('could not open window', file=sys.stderr)
        sys.exit(8)
    sys.exit(0)
subprocess.Popen(request['command'], env=dict(REGENT_HOME='/invalid', HOME=str(home), PATH='/usr/bin:/bin',
                     REX_BLOCK='block:fixture'), cwd=request['cwd'], start_new_session=True,
                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
""")
layout.chmod(0o700)
(config / "config.toml").write_text("""[layouts]
fixture="launch"
empty=["./launch","empty"]
broken=["./launch","fail"]
tab=["./launch"]
""")
# Only this fake fallback binary can be found, including when requesting focus.
binary = home / ".local/bin/rex"
binary.parent.mkdir(parents=True)
binary.write_text("""#!/bin/sh
echo "$*" >> "$REGENT_HOME/rex-log"
echo '{"session_id":"s","block":{"window_id":"w"}}'
""".replace("$REGENT_HOME", str(home)))
binary.chmod(0o700)
# Node's own directory may hold an installed rex, so only a link to node goes on PATH.
node = home / "node-bin"
node.mkdir()
(node / "node").symlink_to(subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip())
os.environ.pop("REGENT_REX")
os.environ.update(HOME=str(home), PATH=os.pathsep.join([str(Path(__file__).parent / "bin"), str(node), "/usr/bin", "/bin"]))
# Keep the SDK double and node on PATH. No command may invoke the default Rex.
# The sole available Rex binary is $HOME/.local/bin/rex.


def done(name):
    until(lambda: not read("show", name)["attached"])
    (home / "tui-done").unlink(missing_ok=True)


def demo():
    roles = config / "roles"
    roles.mkdir()
    (roles / "viewer.toml").write_text('layout="fixture"\nattach=true\n')
    project = home / "project name"
    project.mkdir()
    run("project", "add", "--name", "demo", str(project))
    file = config / "projects/demo.toml"
    file.write_text('layout="tab"\nrex_session="Session"\n' + file.read_text())
    return project, file


def layouts():
    project, _ = demo()
    run("new", "parent", "-H", "none", cwd=project)
    run("new", "bot", "--role", "viewer", "--parent", "demo:parent", "--no-attach")
    bot = "demo:bot"
    plan = read("attach", bot, "--dry-run", "--rex-block", "block:origin")
    assert plan["argv"] == [str(layout)] and "role viewer" in plan["source"], plan
    data = plan["request"]
    assert data["origin"] == dict(block="block:origin") and data["focus"]
    assert data["parent"]["name"] == "parent" and data["project"]["rexSession"] == "Session"
    assert data["command"][:3] == [str(cli), "attach", data["thread"]["id"]]
    parent = data["parent"]["id"]
    assert not read("attach", bot, "--dry-run", actor=parent)["request"]["focus"]
    assert read("attach", bot, "--layout", "tab", "--dry-run")["layout"] == "tab"
    assert not read("show", bot)["attached"]
    assert not (home / "observed").exists()
    for flags in (["--layout", "typo"], ["--rex-block", "invalid"], ["--focus", "--no-focus"],
                  ["--here", "--layout", "tab"], ["--here", "--via", "job-100"]):
        run("attach", bot, *flags, fail=True)
    run("new", "no", "--attach", "--no-attach", fail=True)
    run("new", "no", "--here", "--no-attach", fail=True)
    run("new", "no", "--here", "--layout", "tab", fail=True)
    fail = run("attach", bot, "--layout", "broken", fail=True)
    assert "could not open window" in fail, fail
    assert read("show", bot)["layout_failure"]
    assert any(a["thread"] == data["thread"]["id"] for a in read("_inbox")["items"])
    run("attach", bot, "--no-focus", env={"REX_BLOCK": "block:origin"})
    until(lambda: read("show", bot)["attached"])
    actual = json.loads((home / "observed").read_text())
    assert not actual["focus"] and actual["origin"] == data["origin"]
    assert actual["command"][0] == str(cli) and "--via" in actual["command"]
    assert not read("show", bot)["layout_failure"]
    assert not read("_inbox")["items"]
    run("attach", bot, "--focus")
    assert "focus -s block:fixture" in (home / "rex-log").read_text()
    assert "human" in run("detach", bot, actor=parent, fail=2)
    assert run("send", bot, "finish", "--wait") == "from the TUI"
    done(bot)
    run("detach", bot)
    # The human's TUI is already closing or closed, so there is nothing left to keep open.
    run("detach", bot, actor=parent)
    run("send", bot, 'sh: "$REGENT_CLI" send human note-to-read', "--wait")
    def unread():
        return any(item["body"] == "note-to-read" for item in read("_inbox")["messages"])
    assert unread()
    run("attach", bot, actor=parent)
    until(lambda: read("show", bot)["attached"])
    assert unread()
    assert run("send", bot, "end", "--wait") == "from the TUI"
    done(bot)
    run("attach", bot, "--no-focus")
    until(lambda: read("show", bot)["attached"])
    assert not unread()
    assert run("send", bot, "end", "--wait") == "from the TUI"
    done(bot)
    run("new", "default", cwd=project)
    assert read("attach", "demo:default", "--dry-run")["layout"] == "tab"
    run("create", "--name", "requested", "--attach", "--layout", "fixture", "task", cwd=project)
    until(lambda: read("show", "demo:requested")["user_at"] > 0)
    done("demo:requested")
    assert json.loads((home / "observed").read_text())["thread"]["name"] == "requested"
    run("create", "--name", "automatic", "--role", "viewer", "task", cwd=project)
    until(lambda: read("show", "demo:automatic")["user_at"] > 0)
    done("demo:automatic")
    run("create", "--name", "local", "--here", "task", cwd=project)
    assert read("show", "demo:local")["user_at"]
    assert not read("show", "demo:local")["attached"]


def project_paths():
    """A project's or role's relative path starts at the project root, wherever the Thread works."""
    project, file = demo()
    script = project / "layouts/place.sh"
    script.parent.mkdir()
    script.write_text(layout.read_text())
    script.chmod(0o700)
    settings = file.read_text()
    assert settings.startswith('layout="tab"')
    elsewhere = home / "elsewhere"
    elsewhere.mkdir()
    run("new", "placed", "--dir", str(elsewhere), cwd=project)
    for value, argv in (('"layouts/place.sh"', [str(script)]),
                        ('["./layouts/place.sh","empty"]', [str(script), "empty"]),
                        (f'"{layout}"', [str(layout)]),
                        ('["place","empty"]', ["place", "empty"])):
        file.write_text(settings.replace('layout="tab"', "layout=" + value))
        plan = read("attach", "demo:placed", "--dry-run")
        assert [os.path.normpath(plan["argv"][0]), *plan["argv"][1:]] == argv and plan["request"]["cwd"] == str(elsewhere), plan
    file.write_text(settings)
    (config / "roles/placer.toml").write_text('layout="layouts/place.sh"\n')
    run("new", "by-role", "--role", "placer", "--dir", str(elsewhere), cwd=project)
    assert read("attach", "demo:by-role", "--dry-run")["argv"] == [str(script)]
    run("attach", "demo:by-role", "--no-focus")
    until(lambda: read("show", "demo:by-role")["attached"])
    assert run("send", "demo:by-role", "end", "--wait") == "from the TUI"
    done("demo:by-role")
    # A name from [layouts] still starts at the configuration directory.
    assert read("attach", "demo:by-role", "--layout", "fixture", "--dry-run")["argv"] == [str(layout)]
    run("new", "stray", "--role", "placer", "--dir", str(elsewhere))
    assert "no project" in run("attach", "stray", "--dry-run", fail=True)


def old_rex():
    """No layout or TUI starts when Rex cannot say whether its pane is open."""
    fake = binary.read_text()
    calls = home / "rex-calls"

    def versions(client, server):
        binary.write_text(f"""#!/bin/sh
echo "$*" >> '{calls}'
case "$*" in
  "--autostart=false version") echo 'rex {client}' ;;
  "--autostart=false server status --json") {server} ;;
  *) echo '{{}}' ;;
esac
""")

    run("new", "guarded")
    observed = home / "observed"
    good = "echo '{\"rex_version\":\"1.0.1\"}'"
    old = "echo '{\"rex_version\":\"0.1.0-preview.22\"}'"
    for client, server, why in (("0.1.0-preview.24", good, "the rex CLI is 0.1.0-preview.24"),
                                ("1.0.1", old, "the Rex server is 0.1.0-preview.22")):
        versions(client, server)
        for flags in ([], ["--layout", "fixture"], ["--here"]):
            error = run("attach", "guarded", *flags, fail=True, env={"REX_BLOCK": "block:here"})
            assert why in error and "Upgrade Rex" in error, (flags, error)
        assert why in read("show", "guarded")["layout_failure"]
        assert why in run("create", "--name", "unborn", "--here", "task", fail=True, env={"REX_BLOCK": "block:here"})
        run("show", "unborn", fail=True)
        assert not read("show", "guarded")["attached"] and not observed.exists()
    assert {line.split(" ", 1)[1] for line in calls.read_text().splitlines()} == {"version", "server status --json"}
    # Outside Rex nothing depends on it, and a server that cannot answer is not judged.
    run("create", "--name", "outside", "--here", "task")
    assert read("show", "outside")["user_at"]
    versions("0.1.0-preview.25", "exit 1")
    run("attach", "guarded", "--layout", "fixture", "--no-focus")
    until(lambda: read("show", "guarded")["attached"])
    assert not read("show", "guarded")["layout_failure"]
    assert run("send", "guarded", "end", "--wait") == "from the TUI"
    done("guarded")
    binary.write_text(fake)


def bundle():
    """Only the CLI inside an app bundle is Rex: Contents/MacOS/Rex is the app."""
    binary.unlink()
    app = home / "Applications/Rex.app/Contents"
    gui = app / "MacOS/Rex"
    helper = app / "Helpers/Rex Server.rex/Contents/MacOS/rex"
    started = home / "app-started"
    for path, text in ((gui, f"touch '{started}'\nexit 1"),
                       (helper, f"echo \"$*\" >> '{home}/rex-log'\necho 'rex 1.0.1'")):
        path.parent.mkdir(parents=True)
        path.write_text("#!/bin/sh\n" + text + "\n")
        path.chmod(0o700)
    report = subprocess.run([cli, "doctor", "--json"], stdout=subprocess.PIPE, text=True, timeout=15)
    rex = next(c for c in json.loads(report.stdout)["checks"] if c["id"] == "rex")
    assert rex["summary"].endswith(f"({helper})"), rex
    (home / "rex-log").unlink()
    run("create", "--name", "here", "--here", "task", env={"REX_BLOCK": "block:here"})
    assert not started.exists()
    assert "--autostart=false version" in (home / "rex-log").read_text()


def pane():
    run("new", "bot")
    for action in ("cancel", "finish", "interrupt"):
        signal = home / action
        mid = run("send", "bot", f"test tool boundary\nsh: while [ ! -e '{signal}' ]; do sleep 0.1; done", "--ask")
        try:
            until(lambda: read("show", "bot")["using_tool"], seconds=4)
        except AssertionError:
            print(action, {k:v for k,v in read("show", "bot").items() if k in ("using_tool","activity","tools","received","turn","host","trouble","pid")})
            signal.touch()
            raise
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 96, 0, 0))
        wrapper = subprocess.Popen([cli, "attach", "bot", "--here"], stdin=slave, stdout=slave, stderr=slave, cwd=home)
        try:
            trace = b""
            def prompt():
                nonlocal trace
                if select.select([master], [], [], .2)[0]:
                    trace += os.read(master, 65536)
                return b"Ctrl-C" in trace
            until(prompt)
            assert b"fixture command" in trace
            assert read("show", "bot")["using_tool"] and not read("show", "bot")["attached"]
            if action == "cancel":
                os.write(master, b"\x1b")
                assert wrapper.wait(timeout=5) == 1
                assert read("show", "bot")["using_tool"] and not read("show", "bot")["yield_until"]
                run("cancel", mid)
                until(lambda: not read("show", "bot")["using_tool"])
            else:
                if action == "finish":
                    # Rex reports its size in a sequence that starts with Esc. That is no Esc key.
                    os.write(master, b"\x1b[48;24;80;384;640t")
                    time.sleep(.5)
                    assert wrapper.poll() is None, "a terminal's report cancelled the attach"
                    signal.touch()
                else:
                    os.write(master, b"\x03")
                assert run("wait", mid, "--timeout", "8") == "from the TUI"
                assert wrapper.wait(timeout=5) == 0
                done("bot")
        finally:
            signal.touch()
            if wrapper.poll() is None:
                wrapper.terminate()
                wrapper.wait(timeout=5)
            os.close(slave)
            os.close(master)


def watcher():
    (home / "test-block-watcher").touch()
    (config / "config.toml").write_text("")
    binary.write_text(f"#!{sys.executable}\n" + """
import json, sys, subprocess, os
from pathlib import Path
home = Path(__file__).parents[2]
if sys.argv[1] == "ls":
    print('{"sessions":[]}')
elif sys.argv[1] == "new":
    args = sys.argv[sys.argv.index("--") + 1:]
    subprocess.Popen(args, cwd=home, env=dict(HOME=str(home), PATH="/bin:/usr/bin", REX_BLOCK="block:ours"),
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True)
    print("{}")
elif sys.argv[1:3] == ["block", "inspect"]:
    assert sys.argv[3:6] == ["-s", "block:ours", "block:ours"]
    (home / "inspected").touch()
    if (home / "block-closed").exists():
        sys.exit("no open block")
    sys.exit("temporarily unavailable")
else:
    sys.exit(2)
""")
    run("new", "owner", "-H", "none")
    run("new", "remote")
    run("attach", "remote", actor="owner")
    until(lambda: read("show", "remote")["user_at"])
    assert "human" in run("detach", "remote", actor="owner", fail=2)
    until(lambda: (home / "inspected").exists())
    assert read("show", "remote")["attached"]
    (home / "block-closed").touch()
    until(lambda: not read("show", "remote")["attached"])
    assert read("show", "remote")["detached_by"] == "daemon"
    (home / "block-closed").unlink()
    run("attach", "remote", actor="owner")
    until(lambda: read("show", "remote")["attached"])
    run("detach", "remote", "--force", actor="owner")
    until(lambda: not read("show", "remote")["attached"])


def timeout():
    run("new", "bot")
    start = time.monotonic()
    status = run("attach", "bot", "--layout", "empty", fail=True, timeout=40)
    assert 29 < time.monotonic() - start < 39 and "within 30 seconds" in status
    assert "30 seconds" in read("show", "bot")["layout_failure"]
    assert "back" in run("send", "bot", "back", "--wait")


globals()[sys.argv[1]]()
