"""Chat through a real PTY. Use the CLI as a second reader and writer."""
from base64 import b64encode
from scratch import config, home, read, run, until
from terminal import Tui

ESC = "\x1b"
PAGE_UP = ESC + "[5~"
PAGE_DOWN = ESC + "[6~"


def sent(name):
    return [e["text"] for e in read("history",name,"--limit","100")["rows"] if e["event"] == "in"]


def row(t, name):
    return next(i for i,line in enumerate(t.lines) if i and name in line and "none" in line)


def visit(t, name):
    t.click(9,row(t,name))
    t.check(lambda v: name in v.lines[0] and "Message" in v.text)


run("new","pilot","-H","none")
run("new","coauthor","-H","none")
mid = run("send","human","**Result** [details](https://example.org/test)",actor="pilot")
with Tui(rows=16,cwd=home) as t:
    t.expect("pilot")
    t.send("\r","Message")
    t.expect("Result details")
    assert "**Result**" not in t.text and b"https://example.org/test" in t.raw
    until(lambda: read("show",mid)["state"] == "Done")
    y = next(i for i,line in enumerate(t.lines) if "Result details" in line)
    t.mouse(0,y)
    t.mouse(6,y,32)
    t.mouse(6,y,release=True)
    t.send("\x07","Copied selection")
    assert b64encode(b"Result") in t.raw
    t.send("\x14","Mouse off")
    assert b"\x1b[?1006l" in t.raw
    t.send("\x14")
    t.check(lambda v:"Mouse off" not in v.text)
    t.send("q?\n**literal**", "**literal**")
    t.send("\x1b[200~\r\nmulti\r\nline\x1b[201~","multi")
    assert not sent("pilot")
    t.send("\x1a")
    t.check(lambda v:"multi" not in v.text)
    t.send("\x19","multi")
    t.send(ESC,"Fleet  Inbox")
    visit(t,"coauthor")
    t.send("another draft","another draft")
    t.send(ESC,"Fleet  Inbox")
    visit(t,"pilot")
    t.expect("multi")
    t.send("\r","Sent")
    assert sent("pilot") == ["q?\n**literal**\nmulti\nline"]
    t.expect("┃ **literal**")
    t.send("-\r")
    until(lambda:sent("pilot")[-1] == "-")
    t.send("partial", "partial")
    q = run("ask","choose fruit",actor="pilot")
    t.expect("Tab next")
    assert "partial" in t.lines[-2] and "Message" in t.lines[-3]
    t.send("\t","Answer "+q)
    t.send("pear", "pear")
    t.send("\t","partial")
    t.send("\t","pear")
    run("answer",q,"apple")
    t.expect("Already closed")
    t.send("\r")
    t.expect("pear")
    assert read("show",q)["reply"] == "apple"
    t.send("\t","partial")
    t.send("\r","Sent")
    q2 = run("ask","next fruit",actor="pilot")
    t.expect("Answer "+q2)
    t.send("/keys\r")
    until(lambda:read("show",q2)["reply"] == "/keys")
    t.send("\x10keyboard shortcuts\r","Chat keys")
    t.send(ESC,"Message")
    t.send(ESC,"Fleet  Inbox")
    visit(t,"coauthor")
    t.expect("another draft")
    t.send(ESC,"Fleet  Inbox")
    note = run("send","human","inbox-origin",actor="pilot")
    t.send("i","inbox-origin")
    t.send("gC","Reply to "+note)
    t.send("from inbox\r","Sent")
    until(lambda:sent("pilot")[-1] == "from inbox")
    t.send(ESC,"Inbox")

# Selection and opening are independent, and a forced Chat always wins.
(config/"config.toml").write_text('[tui]\nopen="attach"\nclick="select"\n[layouts]\ntab="capture"\n')
capture = config/"capture"
capture.write_text('#!/bin/sh\ncat > "$REGENT_HOME/attached"\nexit 3\n')
capture.chmod(0o700)
run("new","bot")
with Tui(cwd=home) as t:
    t.expect("bot")
    t.click(10,row(t,"coauthor"))
    t.send("C","Message")
    assert "coauthor" in t.lines[0]
    t.send(ESC,"Fleet  Inbox")
    t.send("G\r")
    until(lambda:(home/"attached").exists() and "bot" in (home/"attached").read_text())
    t.send("C","Message")
    for choice in ["y","d","Y"]:
        mid = run("send","bot","need approval","--ask")
        t.expect("y once")
        t.expect("Working directory")
        t.expect("pwd")
        t.send("\x1b[200~Y\r\x1b[201~\x1b[121;1:2u\r")
        t.send(choice,"Enter confirm")
        t.send(ESC,"y once")
        assert len(read("show","bot")["approvals"]) == 1
        t.send(choice,"Enter confirm")
        if choice == "d":
            t.send("not here","not here")
        t.send("\r")
        assert ("not here" if choice=="d" else "allow") in run("wait",mid,"--timeout","5s")
        t.check(lambda v: "y once" not in v.text)
    assert len(read("show","bot")["grants"]) == 1
    t.send(ESC,"Fleet  Inbox")
