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
