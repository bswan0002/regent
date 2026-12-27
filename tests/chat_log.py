"""Scrollback, read receipts and exactly-once retry on a severed response."""
from scratch import home, read, relay, run, until
from terminal import Tui

run("new","reader","-H","none")
first = run("send","human","top-visible",actor="reader")
for i in range(90):
    run("send","reader",f"distinct number {i:02} repeated words to exercise screen reflow")
with Tui(rows=14, cols=72, cwd=home) as t:
    t.expect("reader")
    t.send("C","number 89")
    assert read("show",first)["state"] == "Queued"
    t.send("\x1b[5~","Jump to latest")
    anchor = t.lines[2]
    mid = run("send","human","bottom-visible",actor="reader")
    t.send("q","q▏")
    assert anchor == t.lines[2] and read("show",mid)["state"] == "Queued"
    t.resize(36,16)
    t.check(lambda v: v.lines[2] and anchor.strip().startswith(v.lines[2].strip()[:12]))
    for _ in range(36):
        t.mouse(8,2,64)
        t.send("\x1b[5~")
        t.pump(.06)
        if "top-visible" in t.text:
            break
    t.expect("top-visible")
    until(lambda: read("show",first)["state"] == "Done")
    t.mouse(8,2,65)
    t.send("\x1b[6~")
    t.send("\x0c","bottom-visible")
    until(lambda: read("show",mid)["state"] == "Done")
    t.resize(19,4)
    t.expect("reader")
    t.send("small","small")
    t.resize(24,12)
    t.expect("number 89")
    t.send("\x1b","all projects")


attempts = []


def lossy(call, forward):
    if call["words"][0] != "send":
        return forward()
    attempts.append(call)
    if len(attempts) in (3,4,5):
        return dict(code=2,error="explicit rejection")
    reply = forward()
    if len(attempts) == 1:
        assert not reply["code"]
        return None  # committed to the daemon but lost on the way back
    return reply


with relay(lossy) as through, Tui(cwd=home,REGENT_HOME=through) as t:
    t.expect("reader")
    t.send("C","Message")
    t.send("send-just-once\r","Delivery unknown")
    t.send("\x1b[A","Use Ctrl+R")
    t.send("\x1b","Fleet")
    t.send("C","Delivery unknown")
    t.send("\x12","Sent")
    assert len(attempts) == 2 and attempts[0]["id"] and attempts[0] == attempts[1]
    t.send("batch-first\r","explicit rejection")
    t.send("batch-second\r","Unsent (2)")
    t.send("amended\r","Unsent (3)")
    t.send("\x1b[A","amended▏")
    t.send(" now","amended now")
    t.send("\x12","Sent")
    t.send("\r")
    until(lambda:len(attempts)==8)
    t.send("\x1b","Fleet")
texts = [m["text"] for m in read("history","reader")["rows"] if m["event"]=="in"]
assert texts.count("send-just-once") == 1 and texts[-3:] == ["batch-first","batch-second","amended now"], texts[-5:]
