"""An Inbox decision needs the whole call on the screen, and an item is seen only
once the selection rests on its text. Each check runs through a real PTY."""
import json
import os
import sys
import time
from scratch import home, read, run, until
from terminal import Tui


def items():
    return read("_inbox")["items"]


def pending(name):
    return read("show", name)["approvals"]


def ask(name, call):
    message = run("send", name, "need approval\ncall: " + json.dumps(call), "--ask")
    until(lambda: pending(name))
    return message


def held(t, name, seconds=.7):
    """The keys already sent must not decide the call."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        t.pump(.05)
    assert pending(name), t.text


def approvals():
    run("new", "bot")
    run("new", "other")
    tail = "rm -rf /tmp/fixture-tail"
    # Too long for Chat at 24 rows, however short the path of the store below it is.
    long = {"command": "echo " + "padding " * 230 + "; " + tail}
    message = ask("bot", long)
    with Tui(cols=80, rows=24, cwd=home) as t:
        t.expect("bot")
        t.send("i", "For you · 1")
        t.expect("review in Chat")
        assert "fixture-tail" not in t.text and "allow" not in t.lines[-1], t.text
        assert str(home) in " ".join(t.lines[-9:]).replace(" ", ""), t.text
        t.send("y")
        t.expect("whole call")
        t.send("Y")
        held(t, "bot")
        # The pane of a wide, tall screen holds the same call, and offers the choice.
        t.resize(160, 60)
        t.expect("fixture-tail")
        t.expect("y/Y allow")
        # The details go away on a short screen, and the choices with them.
        t.resize(80, 7)
        t.check(lambda s: "For you" in s.text and "allow" not in s.text)
        t.send("yY")
        held(t, "bot")
        # Chat is the way through at any size that fits it.
        t.resize(80, 24)
        t.expect("review in Chat")
        t.send("C", "PgUp read it all")
        for _ in range(40):
            t.send("\x1b[5~")
            t.pump(.15)
            if "PgUp read it all" not in t.text:
                break
        # The first y goes back to the call's end, where the choices are.
        t.send("y", "Choose again")
        t.expect("y once")
        t.send("y", "Enter confirm")
        t.send("\r")
        assert "allow" in run("wait", message, "--timeout", "6s")
        t.send("\x1b", "Inbox")

        # A key can only decide the call that was on the screen when it was typed.
        first = ask("bot", {"command": "first"})
        ask("other", {"command": "second", "note": "hidden\u202e\u0007text"})
        t.check(lambda s: "For you · 2" in s.text)
        t.send("g", "y/Y allow")
        t.check(lambda s: '"first"' in " ".join(s.lines[-9:]))
        t.send("jy")
        t.check(lambda s: '"second"' in " ".join(s.lines[-9:]))
        assert "\\u202e" in t.text and "\\u0007" in t.text, t.text
        held(t, "other")
        assert pending("bot")
        # A closing overlay hid the call too.
        t.send("?", "Fleet keys")
        t.send("?y")
        held(t, "other")
        t.expect("y/Y allow")
        t.send("y")
        until(lambda: not pending("other"))
        assert pending("bot")
        t.send("g")
        t.check(lambda s: '"first"' in " ".join(s.lines[-9:]) and "y/Y allow" in s.text)
        t.send("Y")
        assert "allow" in run("wait", first, "--timeout", "6s")
        assert len(read("show", "bot")["grants"]) == 1


def seen():
    def fresh():
        return {a["thread"] for a in items() if not a["seen"]}

    ids = {}
    for name in ["one", "two", "three", "writer", "late"]:
        ids[name] = read("new", name, "-H", "none")["id"]
    for name in ["one", "two", "three"]:
        run("ask", f"question from {name}", actor=name)
    until(lambda: len(items()) == 3)
    with Tui(cols=100, rows=24, cwd=home) as t:
        t.expect("writer")
        # Passing over the first two on the way to the last leaves them new.
        t.send("i", "question from three")
        t.send("j")
        t.send("j")
        until(lambda: ids["three"] not in fresh())
        assert fresh() == {ids["one"], ids["two"]}, items()
        # Resting on one is enough. No key acts on it.
        t.send("k")
        until(lambda: ids["two"] not in fresh())
        assert fresh() == {ids["one"]}
        # A covered item, or one too short to read, is not in front of the user.
        t.send("?", "Fleet keys")
        t.send("?")
        t.resize(100, 7)
        t.check(lambda s: "question from one" in s.text)
        t.send("k")
        time.sleep(1.2)
        t.pump()
        assert fresh() == {ids["one"]}
        t.resize(100, 24)
        # A frame that nobody reads fills the terminal, and the client waits to draw.
        t.check(lambda s: not fresh())
        for a in items():
            run("answer", a["action"], "done")
        t.expect("Inbox clear")
        t.send("ii", "Inbox clear")
        # Nobody chose an arrival that takes an empty Inbox's selection.
        run("ask", "arrived later", actor="late")
        t.expect("arrived later")
        time.sleep(1.2)
        t.pump()
        assert fresh() == {ids["late"]}
        t.send("g")
        until(lambda: not fresh())
        # A Message has its own receipt, and stays new until it is read.
        mail = run("send", "human", "only a note", actor="writer")
        t.expect("only a note")
        t.send("G")
        t.check(lambda s: "only a note" in " ".join(s.lines[-9:]))
        time.sleep(1.2)
        t.pump()
        assert fresh() == {ids["writer"]}
        t.send("x")
        until(lambda: read("show", mail)["state"] != "Queued")


{"approvals": approvals, "seen": seen}[sys.argv[1]]()
