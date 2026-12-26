"""Exercise the actual argv, stdio, exit status and terminal behavior."""
import json
import os
import pty
import select
import shutil
import signal
import subprocess
import time
from scratch import cli, home, read, run, until

tools = home / "custom"
tools.mkdir()
os.environ["PATH"] = f"{tools}:" + os.environ["PATH"]


def make(name, script):
    path = tools / ("regent-" + name)
    path.write_text("#!/bin/sh\n" + script)
    path.chmod(0o700)


def call(*args, data=""):
    return subprocess.run([cli, *args], input=data, capture_output=True, text=True, timeout=10, cwd=home)


make("thing", 'printf "%s|" "$@"; echo; cat; echo side >&2; exit 19')
make("list", "exit 33")
make("term", "echo waiting; exec sleep 15")
make("dead", "exit 7")
c = call("thing", "a b", "--help", "--unknown", "--", "--json", data="payload")
assert (c.stdout,c.stderr,c.returncode) == ("a b|--help|--unknown|--|--json|\npayload","side\n",19), c
assert call("dead").returncode == 7
# A hook that tolerates 2 must still hear of every mistake, whoever finds it.
for args in [("foo/bar",), ("--log-level", "info", "thing"), ("nothing",)]:
    c = call(*args)
    assert c.returncode == 1 and c.stderr.startswith("regent: "), c
assert not (home/"generation").exists()
with subprocess.Popen([cli, "term"], stdout=subprocess.PIPE, cwd=home, text=True) as sleeper:
    assert sleeper.stdout.readline().strip() == "waiting"
    sleeper.send_signal(signal.SIGTERM)
    assert sleeper.wait(timeout=4) == 143

assert "regent-<name>" in run("--help")
assert "regent send " in run("help", "send") and "--mode" in run("send", "-h")
assert run("-v") == run("list","--version")
assert read("--version")["build"]
assert "regent new" in read("new","--help")["help"]
assert "log level" in run("list","--log-level=garbage",fail=True)
for shell in ("bash", "fish", "zsh", "powershell", "pwsh", "sh"):
    code = run("--completions", shell)
    assert "create" in code and "doctor" in code
    if shell in ("sh","bash","zsh","fish") and shutil.which(shell):
        command = [shell, "-n"]
        if shell == "zsh":
            command.insert(1, "-f")
        subprocess.run(command, input=code, text=True, check=True, timeout=3, cwd=home)
assert not (home / "generation").exists()
assert "terminal" in run("new", "--wizard", fail=True)
assert read("list") == []
for args in [("new","foo","--bad"),("daemon","bad"),("wait",),("set","unknown"),("send","x","--mode"),
             ("wait","m999","--timeout","1s"),("archive","unknown","--if-idle"),("detach","unknown")]:
    c = call(*args, "--json")
    assert c.stdout, c
    assert c.returncode == 1 and json.loads(c.stdout)["error"] and not c.stderr, c

# Wizard arguments are single fields. A cancelled review must do no work.
for name, answer in [("cancelled","n"),("tester","y")]:
    master, slave = pty.openpty()
    with subprocess.Popen([cli,"new","--wizard"], cwd=home, stdin=slave, stdout=slave, stderr=slave) as child:
        os.close(slave)
        try:
            os.write(master, f"{name}\n--harness=none\n\n{answer}\n".encode())
            end = time.monotonic()+4
            while time.monotonic()<end and child.poll() is None:
                if select.select([master], [], [], .1)[0]:
                    try:
                        os.read(master,8192)
                    except OSError:
                        break
            assert child.wait(timeout=2) == 0
        finally:
            os.close(master)
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=4)
assert [t["name"] for t in read("list")] == ["tester"]
mid = run("send","tester","--ask","-",data="line one\nline two")
assert json.loads(run("wait", mid, "--json", "--timeout", "1s", fail=2))["error"].endswith(mid)
assert read("next","tester")[0]["body"] == "line one\nline two"
assert read("settle","tester",data="ack")["ok"]
assert read("wait", mid)["reply"] == "ack"
literal = run("send","tester","--","--help","--version","--json","--wizard")
assert read("show",literal)["body"] == "--help --version --json --wizard"
c = call("list","--log-level", "debug","--json")
assert "list" in c.stderr and len(json.loads(c.stdout)) == 1
assert not call("--log-level=none", "list").stderr
assert read("detach","tester")["output"] == "headless"
assert json.loads(run("ask","question","--json"))["question"]
assert "stdin" in run("send","tester","-",data="",fail=True)
assert "unknown option" in run("send","tester","--no-such-option",fail=True)
for args in [
    ("list","stray"), ("requests","one","two"), ("inbox","other"), ("up","abc"),
    ("set","tester","--role","ghost"), ("budget","tester","--force"),
    ("run","--harness","none","--","false"), ("new","other","--name","oops"),
    ("send","tester","hello","--mode","steer","--now"), ("rename","tester","oops","--reset"),
]:
    c = call(args[0], "--json", *args[1:])
    assert c.returncode and json.loads(c.stdout)["error"], (args, c)
assert json.loads(run("ask","--json","--","--help"))["body"] == "--help"
# A reason is prose: it may start with dashes, and a real flag after it is still a flag.
for reason in (["--reason", "--not needed"], ["--reason=--json"]):
    mid = run("send","tester","--ask","work")
    assert run("cancel", mid, *reason) == "cancelled " + mid
    assert reason[-1].removeprefix("--reason=") in read("show", mid)["reply"]
    assert read("stop","tester",*reason)["stop_reason"] == reason[-1].removeprefix("--reason=")
mid = run("send","tester","--ask","work")
for args in [("cancel",mid,"--reason","--json"), ("stop","tester","--reason","--json"), ("cancel",mid,"--reason","--help")]:
    c = call(*args)
    assert c.returncode and "--reason needs a value" in c.stdout + c.stderr, (args, c)
assert read("show", mid)["state"] == "Queued"
assert [t["name"] for t in read("list")] == ["tester"]
