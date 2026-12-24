"""Exercise Rex against a private foreground server, never the default endpoint."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


@contextmanager
def private_server():
    rex = Path(shutil.which("rex")).absolute()
    with tempfile.TemporaryDirectory(prefix="regent-rex-", dir="/tmp") as directory:
        root = Path(directory).resolve()
        socket = root / "only.sock"
        endpoint = "unix://" + str(socket)
        config = root / "config.lua"
        config.write_text("-- empty\n")
        profile = root / "profile"
        profile.mkdir()
        env = dict(HOME=str(profile), USER="fixture", PATH="/usr/bin:/bin:/usr/sbin:/sbin",
                   TMPDIR=str(root), SHELL="/bin/sh", LANG="en_US.UTF-8", REX_SERVER=endpoint,
                   XDG_STATE_HOME=str(profile / "state"), XDG_CONFIG_HOME=str(profile / "config"),
                   XDG_DATA_HOME=str(profile / "data"), XDG_CACHE_HOME=str(profile / "cache"))
        command = [rex, "-S", endpoint, "--autostart=false"]
        logs = root / "server.log"
        with logs.open("w") as out:
            server = subprocess.Popen([rex, "server", "run", "--listen", endpoint, "--state-dir",
                                       root / "state", "--restore=false", "--no-fs", "--config", config],
                                      stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                      cwd=root, env=env)
        try:
            for _ in range(100):
                if socket.is_socket() or server.poll() is not None:
                    break
                time.sleep(.05)
            assert server.poll() is None and socket.is_socket(), logs.read_text()[:512]

            def rx(*args):
                assert server.poll() is None and socket.is_socket()
                return json.loads(subprocess.check_output([*command, *args, "--json"], cwd=root,
                                                          text=True, env=env, timeout=10))

            assert not rx("ls").get("sessions")
            print("private Rex", rx("version"), flush=True)
            yield root, command, rx, env
        finally:
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()


if __name__ == "__main__" and sys.argv[1:] == ["--probe"]:
    with private_server() as (root, command, rx, env):
        opened = json.loads(subprocess.check_output([*command, "new", "scratch", "--shell=none", "-c", root,
                                                      "--json", "--", "/bin/sleep", "1"], text=True,
                                                     cwd=root, env=env, timeout=10))
        sid = opened["session_id"]
        block = opened["initial_windows"][0]["block_ids"][0]
        place = rx("block", "inspect", "-s", block, block)
        assert place["session_id"] == sid
        assert place["block"]["window_id"] == opened["initial_windows"][0]["window_id"]
        print("private session, window, block resolved", flush=True)
        time.sleep(1.1)


def pinned_client(root, command, env):
    # Never give the tested daemon a route to a different Rex server.
    wrapper = root / "rex"
    wrapper.write_text("""#!/bin/sh
set -eu
test "$1" = "-S" && test "$2" = "%s" && test "$3" = "--autostart=false" || exit 95
exec "%s" "$@"
""" % (env["REX_SERVER"], command[0]))
    wrapper.chmod(0o700)
    return wrapper


def run_layouts():
    from scratch import cli, config, home, read, run, until
    with private_server() as (root, command, rx, env):
        wrapper = pinned_client(root, command, env)
        os.environ.clear()
        os.environ.update(env, REGENT_HOME=str(home), REGENT_CONFIG_DIR=str(config), REGENT_REX=str(wrapper),
                          REGENT_CLAUDE_SDK=str(Path(__file__).parent / "claude.mjs"), R=str(cli))
        os.environ["PATH"] = f"{root}:{Path(__file__).parent}/bin:/usr/bin:/bin"
        project = home / "layout"
        project.mkdir()
        marker = root / "finish"
        anchor = """from pathlib import Path
import time,sys
for _ in range(800):
    if Path(sys.argv[1]).exists(): break
    time.sleep(.1)
"""
        opened = json.loads(subprocess.check_output([*command, "new", "layout", "--shell=none", "-c", root,
                                                      "--json", "--", sys.executable, "-c", anchor, marker],
                                                     env=env, cwd=root, text=True, timeout=10))
        session = opened["session_id"]
        origin = opened["initial_windows"][0]["block_ids"][0]
        try:
            run("project", "add", str(project))
            for layout in ("tab", "float"):
                name = f"layout:{layout}"
                run("new", layout, "--project", "layout")
                plan = read("attach", name, "--layout", layout, "--rex-block", origin, "--dry-run")
                assert plan["request"]["command"][0] == str(cli)
                assert not read("show", name)["attached"]
                run("attach", name, "--layout", layout, "--rex-block", origin, "--no-focus", timeout=40)
                until(lambda: read("show", name)["attached"])
                a = read("show", name)
                block = a["block"]
                place = rx("block", "inspect", "-s", block, block)
                assert place["session_id"] == session and block != origin
                assert (place["block"]["window_id"] == opened["initial_windows"][0]["window_id"]) == (layout == "float")
                run("attach", name, "--focus")
                assert read("show", name)["block"] == block
                assert run("send", name, "from isolated Rex", "--wait") == "from the TUI"
                until(lambda: not read("show", name)["attached"])
                run("detach", name)
                print("real Rex", layout, "placement, refocus, delivery and close", flush=True)
                (home / "tui-done").unlink(missing_ok=True)
            # Opening in another project creates a new session on this server only.
            second = home / "second"
            second.mkdir()
            run("project", "add", str(second))
            run("new", "fresh", "--project", "second")
            run("attach", "second:fresh", "--no-focus", timeout=40)
            until(lambda: read("show", "second:fresh")["attached"])
            names = {s["label"] for s in rx("ls")["sessions"]}
            assert names == {"layout", "second"}, names
            assert run("send", "second:fresh", "end", "--wait") == "from the TUI"
            until(lambda: not read("show", "second:fresh")["attached"])
        finally:
            marker.touch()
            run("daemon", "stop")


if __name__ == "__main__" and sys.argv[1:] == ["--layouts"]:
    run_layouts()


def run_fleet():
    """What Rex itself keeps of the Fleet: its program status, and the marks of a Thread
    whose TUI opens, runs and closes in another tab."""
    from scratch import cli, config, home, read, run, until
    with private_server() as (root, command, rx, env):
        os.environ.clear()
        os.environ.update(env, REGENT_HOME=str(home), REGENT_CONFIG_DIR=str(config),
                          REGENT_REX=str(pinned_client(root, command, env)),
                          REGENT_CLAUDE_SDK=str(Path(__file__).parent / "claude.mjs"), R=str(cli))
        # Slow to open and to close, as the real one is, so that both can be seen.
        slow = root / "claude"
        slow.write_text(f"""#!/bin/sh
trap 'sleep 1.5; exit 0' TERM HUP INT
sleep 1.5
"{Path(__file__).parent}/bin/claude" "$@" &
wait
""")
        slow.chmod(0o700)
        os.environ["PATH"] = f"{root}:{Path(__file__).parent}/bin:/usr/bin:/bin"
        project = home / "desk"
        project.mkdir()
        run("project", "add", str(project))
        run("new", "pilot", cwd=project)
        asker = read("new", "asker", "-H", "none", cwd=project)["id"]
        names = ["REGENT_HOME", "REGENT_CONFIG_DIR", "REGENT_REX", "REGENT_CLAUDE_SDK", "PATH", "HOME"]
        opened = json.loads(subprocess.check_output(
            [*command, "new", "fleet", "--shell=none", "--keep-open", "-c", project,
             *[part for name in names for part in ("--env", name)], "--json", "--", cli, "tui"],
            env=dict(os.environ), cwd=root, text=True, timeout=10))
        session = opened["session_id"]
        block = opened["initial_windows"][0]["block_ids"][0]

        def call(method):
            return json.loads(subprocess.check_output([*command, "block", "call", "-s", session, "-b", block, method],
                                                      env=env, cwd=root, text=True, timeout=10))

        def status():
            return [(r["state"], r.get("kind"), r.get("app"), r.get("msg")) for r in call("program_status")["records"]]

        def screen():
            return subprocess.check_output([*command, "capture", "-s", session, "-b", block],
                                           env=env, cwd=root, text=True, timeout=10)

        def pilot(name="pilot"):
            return next((line for line in screen().splitlines()[1:-1] if f" {name}" in line), "")

        try:
            until(lambda: "○ pilot" in screen())
            assert status() == [], status()
            first = run("ask", "which way?", actor=asker)
            until(lambda: status() == [("blocked", "question", "regent", "1 needs you")])
            second = run("ask", "and then?", actor=asker)
            until(lambda: status() == [("blocked", "question", "regent", "2 need you")])
            assert "Inbox 2 · 2 new" in screen() and "asker !2•" in pilot("asker"), screen()
            run("answer", first, "left")
            run("answer", second, "stop")
            until(lambda: status() == [])
            print("real Rex program status", "1, 2, cleared", flush=True)

            opening = subprocess.Popen([cli, "attach", "desk:pilot", "--layout", "tab", "--rex-block", block, "--no-focus"],
                                       cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
            until(lambda: "pilot ◇" in pilot() and "attaching" in pilot(), 20)
            until(lambda: "pilot ◆" in pilot() and "attached" in pilot(), 20)
            assert opening.wait(timeout=30) == 0, opening.stderr.read()
            assert read("show", "desk:pilot")["block"] != block
            run("detach", "desk:pilot")
            until(lambda: "pilot ◇" in pilot() and "closing" in pilot())
            until(lambda: "headless" == next(row["mode"] for row in read("list", cwd=project) if row["name"] == "pilot"), 20)
            until(lambda: "◇" not in pilot() and "◆" not in pilot())
            print("real Rex marks", "attaching, attached, closing, headless", flush=True)

            # Leaving takes the report back while the tab stays open.
            run("ask", "still there?", actor=asker)
            until(lambda: status())
            subprocess.run([*command, "send", "-s", session, "-b", block, "q"], env=env, cwd=root, check=True, timeout=10,
                           stdout=subprocess.DEVNULL)
            until(lambda: status() == [])
            print("real Rex quit", "cleared", flush=True)
        finally:
            run("daemon", "stop")


if __name__ == "__main__" and sys.argv[1:] == ["--fleet"]:
    run_fleet()
