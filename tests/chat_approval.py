"""Chat allows a call only once all of it was on screen, on a real PTY."""
import json
from scratch import home, read, run, until
from terminal import Tui

ESC, PAGE_UP, PAGE_DOWN = "\x1b", "\x1b[5~", "\x1b[6~"

run("new","bot")


def pending():
    return read("show","bot")["approvals"]


def ask():
    mid = run("send","bot","need approval","--ask")
    until(pending)
    return mid


with Tui(cwd=home) as t:
    t.expect("bot")
    t.send("jC","Message")
    mid = ask()
    t.expect("y once")
    # Too short or narrow to show a call: it can be denied there, not allowed.
    for cols, rows in [(80,5),(80,6),(27,20),(80,3),(80,2)]:
        t.resize(cols,rows)
        t.pump(.4)
        for choice in "yY":
            t.send(choice)
            t.pump(.2)
            t.send("\r")
            t.pump(.4)
            assert len(pending()) == 1, (cols,rows,choice,t.text)
    assert "d deny" in t.text or rows < 4
    # Shrinking the pane after the choice takes the choice back.
    t.resize(80,20)
    t.expect("y once")
    t.send("y","Enter confirm")
    t.resize(80,5)
    t.pump(.4)
    t.send("\r")
    t.pump(.4)
    assert len(pending()) == 1
    # A call can be denied at any size, with the reason typed blind.
    t.send("d","Enter confirm")
    t.send("\r")
    assert "deny" in run("wait",mid,"--timeout","5s")
    t.resize(60,14)
    t.pump(.4)
    # What a terminal would hide is spelled out, and where the call runs.
    call = dict(command="echo safe\u202e; "+" ".join(f"step{i:03}" for i in range(120))+" ; rm tail", cwd="/named/place")
    mid = run("send","bot","need approval\ncall: "+json.dumps(call,ensure_ascii=False),"--ask")
    until(pending)
    t.expect("PgUp read it all")
    assert "Working directory  /named/place" in t.text and "step000" not in t.text
    for choice in "yY":
        t.send(choice,"Read the whole call")
        t.send("\r")
        t.pump(.3)
    assert len(pending()) == 1
    for _ in range(40):
        t.send(PAGE_UP)
        t.pump(.15)
        if "step000" in t.text:
            break
    t.expect("\\u202e")
    # Its end, with the directory, must be back beside the choices.
    assert "Working directory" not in t.text
    t.send("y","Choose again")
    t.expect("Working directory  /named/place")
    t.send("\r")
    t.pump(.3)
    assert len(pending()) == 1
    t.send("y","Enter confirm")
    t.send("\r")
    assert "allow" in run("wait",mid,"--timeout","5s")
    t.send(ESC,"Fleet")
