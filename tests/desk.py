"""Drive attention actions without reading the live inbox or a real model."""
from scratch import home, read, run, until
from terminal import Tui

run("new","pilot","-H","none")
run("new","bot")
run("new","limited","-H","none","--wake-budget","1")
mid = run("send","human","which one?\nsecond line",actor="pilot")
with Tui(cwd=home) as t:
    t.expect("pilot")
    t.send("i", "second line")
    t.send("r","Reply to pilot")
    t.send("\x1b[200~answer\r\nmore\x1b[201~", "answer more")
    assert read("show",mid)["state"] == "Queued"
    t.send("\r","Sent")
    until(lambda:read("show",mid)["state"] == "Done")
    assert read("next","pilot")[0]["body"] == "answer more"
    run("settle","pilot",data="ok")
    q = run("ask","name it",actor="pilot")
    t.expect("Questions")
    t.send("grchosen","Answer pilot")
    t.send("\r")
    until(lambda:read("show",q)["reply"] == "chosen")
    q = run("ask","another",actor="pilot")
    t.expect("another")
    t.send("grmy draft","my draft")
    run("answer",q,"by another client")
    t.expect("Already closed")
    t.send("\r")
    t.expect("my draft")
    t.send("\x1b","Inbox")
    assert read("show",q)["reply"] == "by another client"
    rq = run("send","human","reply needed","--ask",actor="pilot")
    t.expect("reply needed")
    t.send("gr","Answer pilot")
    t.send("also answered\r")
    until(lambda:read("show",rq)["reply"] == "also answered")
    for key in ["d","y","Y"]:
        msg = run("send","bot","need approval","--ask")
        t.expect("Approvals")
        t.send("g")
        if key == "d":
            t.send("\x1b[200~y\x1b[201~\x1b[121;1:2u")
            t.send("d","Deny bot")
            t.send("because test\r")
            assert "because test" in run("wait",msg,"--timeout","4s")
        else:
            t.expect("y/Y allow")
            t.send(key)
            assert "allow" in run("wait",msg,"--timeout","4s")
        t.check(lambda s:"Approvals" not in s.text)
    assert len(read("show","bot")["grants"]) == 1
    run("send","limited","first",actor="pilot")
    run("next","limited")
    run("settle","limited",data="ok")
    held = run("send","limited","too much",actor="pilot")
    t.expect("spent its wake budget")
    t.send("gb")
    until(lambda:not read("show",held)["held"])
    assert read("next","limited")[0]["body"] == "too much"
