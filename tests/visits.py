"""Controls for Chat-local commands, including order, output and exit."""
import json
import signal
import termios
import time
from scratch import config, home, read, run, until
from terminal import Tui

script = config/"visit"
script.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sys, time
root = pathlib.Path(os.environ["REGENT_HOME"])
item = json.loads(sys.stdin.readline())
assert not sys.stdin.read() and "FORBIDDEN" not in os.environ
assert os.environ.get("REX_BLOCK") == (item["origin"] or {}).get("block")
assert item["version"] == 1
with (root/"observed").open("a") as out:
    out.write(json.dumps(item)+"\\n")
if item["event"] == "enter":
    mode = (root/"mode").read_text()
    if mode == "long": time.sleep(10)
    if mode == "hold":
        while not (root/"go").is_file(): time.sleep(.01)
    if mode == "big": print("z"*4097)
    if mode == "noisy": print("z"*4097,file=sys.stderr)
    if mode == "bad":
        print("secret command failure",file=sys.stderr)
        sys.exit(1)
    print(" opaque["+item["thread"]["name"]+"] ")
""")
script.chmod(0o700)
settings = config/"config.toml"
settings.write_text('[tui]\nchat_enter="visit"\nchat_leave=["./visit"]\n')
project = home/"project"
project.mkdir()
run("project","add",str(project))
one = read("new","first","-H","none",cwd=project)["id"]
two = read("new","second","-H","none",cwd=project)["id"]
mode = home/"mode"
observed = home/"observed"


def events():
    return [json.loads(line) for line in observed.read_text().splitlines()] if observed.exists() else []


mode.write_text("hold")
with Tui(cwd=project,FORBIDDEN="do not forward",REX_BLOCK="block:fixture") as t:
    t.expect("second")
    for i in range(5):
        t.send("C","Message")
        if i==0:
            until(lambda:events())
            t.send("still typing","still typing")
        if i==4:
            t.expect("Skipped this pair")
        t.send("\x1b","Fleet")
        t.send("j" if i%2==0 else "k")
    assert len(events()) == 1
    (home/"go").touch()
    until(lambda: len(events())==8)
for i,v in enumerate(events()):
    assert v["event"] == ("leave" if i%2 else "enter")
    name = ("first" if i%4<2 else "second")
    assert v["thread"] == {"name":name, "id":one if name=="first" else two}, events()
    assert v["origin"]["block"] == "block:fixture" and v["project"]["name"] == "project"
    assert v["state"] == ("opaque["+name+"]" if i%2 else None)
with Tui(cwd=project,REGENT_AGENT=one) as t:
    t.expect("second")
    t.send("C","Message")
    t.send("can type","can type")
    t.send("\x1b","Fleet")
assert len(events()) == 8
for failure in ["big","noisy","bad","long"]:
    mode.write_text(failure)
    start = time.monotonic()
    with Tui(cwd=project) as t:
        t.expect("second")
        t.send("C","Message")
        t.expect("chat_enter failed")
        assert "secret command" not in t.text
        t.send("\x1b","Fleet")
    last = events()[-1]
    assert last["event"] == "leave" and last["state"] is None and last["origin"] is None
    if failure == "long":
        assert 1.8 < time.monotonic()-start < 5

mode.write_text("ok")
for sig in [signal.SIGTERM,signal.SIGHUP]:
    n = len(events())
    t = Tui(cwd=project)
    try:
        t.expect("first")
        t.send("C","Message")
        until(lambda:len(events())>n)
        t.app.send_signal(sig)
        rc = t.app.wait(5)
        for _ in range(5):
            t.pump()
        assert b"\x1b[?1049l" in t.raw and b"\x1b[?1006l" in t.raw, (rc,t.raw[-120:])
        assert termios.tcgetattr(t.slave)[3]&termios.ICANON
        assert len(events()) == n+2 and events()[-1]["event"] == "leave"
    finally:
        t.__exit__(Exception,None,None)

# A malformed edit cannot carry over a previously enabled command or
# unexpectedly launch the user's native TUI.
n = len(events())
with Tui(cwd=project) as t:
    t.expect("first")
    settings.write_text("[tui]\nopen='attach'\nchat_enter=4\n")
    t.send("\r","Message")
    t.expect("chat_enter")
    t.send("\x1b","Fleet")
assert len(events()) == n
settings.write_text("[tui]\nchat_enter='missing'\nchat_leave='visit'\n")
with Tui(cwd=project) as t:
    t.expect("first")
    t.send("C","chat_enter failed")
    t.send("\x1b","Fleet")
assert len(events()) == n+1 and events()[-1]["state"] is None
