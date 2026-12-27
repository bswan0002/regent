"""The Codex driver against a scripted app-server: races and requests that a real one rarely makes."""
import json
import os
import signal
import subprocess
import sys
import time
from codex_double import ask, begin, child, codex, end, event, heard, pilot, read_by, rows, said, sent, state, tell, told
from scratch import cli, home, read, run, until

run("new", "pilot", "-H", "codex", "--permission-mode", "manual")


def closing(number, how):
    """The daemon stops just as a turn ends that never read its steer, and the host hears of both at once."""
    text, starts = f"left-{number}", len(heard("turn/start"))
    request = ask(f"work before the stop {number}")
    turn = begin(sent("turn/start", starts + 1)["clientUserMessageId"])
    until(lambda: pilot()["begun"])
    viewer = None

    def attach():
        opened = subprocess.Popen([cli, "attach", "pilot", "--here"], cwd=home, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        until(lambda: (codex / "tui").exists() and pilot()["attached"])
        return opened

    if how == "in an open TUI":
        viewer = attach()
    tell(answer="turn/steer", turnId=turn)
    steers = len(heard("turn/steer"))
    note = run("send", "pilot", "--mode", "steer", text)
    sent("turn/steer", steers + 1)
    until(lambda: not pilot()["pending"])
    old = pilot()["host"]
    os.kill(old, signal.SIGSTOP)
    try:
        end(turn, f"answer {number}")
        if how == "after a stop":
            run("stop", "pilot")
        quit = subprocess.Popen([cli, "daemon", "stop"], cwd=home, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(1)
    finally:
        os.kill(old, signal.SIGCONT)
    if viewer:
        (codex / "tui").unlink(missing_ok=True)
        viewer.wait(timeout=15)
        viewer = None
    assert quit.wait(timeout=20) == 0, how
    if how == "after a stop":
        last = ask("anything left?")
        prompt = sent("turn/start", starts + 2)
        assert "anything left?" in json.dumps(prompt) and text not in json.dumps(prompt)
        end(begin(prompt["clientUserMessageId"]), "nothing")
        assert run("wait", last, "--timeout", "9") == "nothing"
        time.sleep(.5)
        assert state(note) == state(request) == "Cancelled" and len(heard("turn/start")) == starts + 2
        return
    if how == "then an attach":
        viewer = attach()
    run("list")
    # The host can also take the close first. Then the turn was cut, and goes on before the note's.
    again = sent("turn/start", starts + 2)
    cut = text not in json.dumps(again)
    if cut:
        end(begin(again["clientUserMessageId"]), f"answer {number}")
        again = sent("turn/start", starts + 3)
    assert text in json.dumps(again), (how, again)
    end(begin(again["clientUserMessageId"]), "seen")
    until(lambda: state(note) == "Done")
    time.sleep(.5)
    assert run("wait", request, "--timeout", "9") == f"answer {number}", how
    assert sum(text in json.dumps(m) for m in heard("turn/start")) == 1, how
    print("a steer left behind,", how, "the turn was cut" if cut else "the turn had ended", flush=True)
    shown = read("show", note)
    assert shown["verdict"] == "read" and shown["read_at"] and pilot()["host"] != old, (how, shown)
    # A turn that goes on is offered the steer once more, and does not read it here either.
    assert cut or shown["deliveries"] == 2, (how, shown)
    if viewer:
        (codex / "tui").unlink()
        viewer.wait(timeout=15)
        until(lambda: not pilot()["attached"])


def models():
    """Whose model a Thread runs."""
    first = ask("one")
    end(begin(sent("turn/start")["clientUserMessageId"]), "one is done")
    assert run("wait", first, "--timeout", "9") == "one is done"
    until(lambda: not pilot()["busy"])
    assert pilot()["model"] == "codex-default"
    # The user's default changes later. A resumed session still gets the Thread's model.
    run("set", "pilot", "--instructions", "Be brief.")
    until(lambda: not pilot()["host"])
    resumed = len(heard("thread/resume"))
    ninth = ask("nine")
    assert sent("thread/resume", resumed + 1)["model"] == "codex-default"
    until(lambda: any("nine" in json.dumps(m) for m in heard("turn/start")))
    assert pilot()["model"] == "codex-default"
    end(begin(heard("turn/start")[-1]["params"]["clientUserMessageId"]), "nine is done")
    assert run("wait", ninth, "--timeout", "9") == "nine is done"

    # A child on Codex starts with that model. One on another harness has none.
    later, other = child("later"), child("other", "-H", "claude")
    assert [read("show", c)["harness"] for c in (later, other)] == ["codex", "claude"]
    assert [read("show", c)["model"] for c in (later, other)] == ["codex-default", ""]
    starts = len(heard("thread/start"))
    run("send", later, "hello")
    assert sent("thread/start", starts + 1)["model"] == "codex-default"
    # A model that somebody named stays, whatever Codex says it runs.
    run("new", "named", "-H", "codex", "--model", "named-model")
    run("send", "named", "hello")
    until(lambda: read("show", "named")["born"])
    assert read("show", "named")["model"] == heard("thread/start")[-1]["params"]["model"] == "named-model"


if sys.argv[1:] == ["models"]:
    models()
    sys.exit()
if sys.argv[1:] == ["closing"]:
    for number, how in enumerate(["headless", "then an attach", "in an open TUI", "after a stop"]):
        closing(number, how)
    sys.exit()

first = ask("one")
prompt = sent("turn/start")
turn = begin(prompt["clientUserMessageId"])
host = until(lambda: pilot()["begun"] and pilot())["host"]


def steer(text, order):
    """Codex answers a steer that its turn does not read. Every order gives one new delivery."""
    number = len(heard("turn/steer")) + 1
    starts = len(heard("turn/start"))
    drops = len(rows("dropped"))
    tell(answer="turn/steer", **(dict(turnId=turn) if order == "accepted, then ended" else dict(hold=True)))
    note = run("send", "pilot", "--mode", "steer", text)
    params = sent("turn/steer", number)
    assert params["expectedTurnId"] == turn and text in params["input"][0]["text"]
    serial = heard("turn/steer")[number - 1]["id"]
    refusal = dict(id=serial, error=dict(code=-32600, message="no active turn to steer"))
    if order == "refused, then ended":
        tell(send=refusal)
    end(turn, f"answer before {text}")
    if order == "ended, then refused":
        tell(send=refusal)
    if order == "ended, then accepted":
        tell(send=dict(id=serial, result=dict(turnId=turn)))
    again = sent("turn/start", starts + 1)
    assert text in again["input"][0]["text"] and again["clientUserMessageId"] != params["clientUserMessageId"]
    end(begin(again["clientUserMessageId"]), "seen")
    until(lambda: state(note) == "Done")
    time.sleep(.5)
    # Once as a steer that nobody read, once as the prompt of its own turn, and never again.
    assert sum(text in json.dumps(m) for m in heard("turn/steer")) == 1, order
    assert sum(text in json.dumps(m) for m in heard("turn/start")) == 1, order
    assert len(rows("dropped")) == drops + 1, order
    shown = read("show", note)
    assert shown["deliveries"] == 2 and shown["verdict"] == "read" and shown["read_at"], (order, shown)
    assert pilot()["host"] == host and not pilot()["trouble"] and not pilot()["turn"], order


for number, order in enumerate(["accepted, then ended", "refused, then ended", "ended, then refused", "ended, then accepted"]):
    if number:
        first = ask(f"work {number}")
        turn = begin(sent("turn/start", 2 * number + 1)["clientUserMessageId"])
        until(lambda: pilot()["begun"])
    steer(f"look-{number}", order)
    assert run("wait", first, "--timeout", "9") == f"answer before look-{number}"

# A steer that the turn did read is finished with it, whatever order its answer comes in.
tell(answer="turn/steer", hold=True)
second = ask("read this one")
turn = begin(sent("turn/start", 9)["clientUserMessageId"])
until(lambda: pilot()["begun"])
note = run("send", "pilot", "--mode", "steer", "look-read")
params = sent("turn/steer", 5)
read_by(turn, params["clientUserMessageId"])
end(turn, "second answer")
tell(send=dict(id=heard("turn/steer")[4]["id"], result=dict(turnId=turn)))
assert run("wait", second, "--timeout", "9") == "second answer"
time.sleep(.5)
assert state(note) == "Done" and read("show", note)["deliveries"] == 1 and len(heard("turn/start")) == 9

# A prompt that Codex refuses once goes again, and is answered once.
tell(answer="turn/start", error=dict(code=-32600, message="busy"), then=dict(turn=dict(id="u")))
time.sleep(.2)
third = ask("refused once")
sent("turn/start", 11)
until(lambda: read("show", third)["deliveries"] >= 2)
time.sleep(.5)
tries = [m["params"]["clientUserMessageId"] for m in heard("turn/start")[9:]]
assert len(tries) == len(set(tries)) == read("show", third)["deliveries"] == 2, tries
end(begin(tries[-1]), "third answer")
assert run("wait", third, "--timeout", "9") == "third answer"
time.sleep(.4)
assert len(heard("turn/start")) == 9 + len(tries)
after = len(heard("turn/start"))

# Regent can send in the moment before a turn says that it is the user's. An
# interrupt takes that prompt back from Codex's queue, and leaves their turn alone.
typed = begin(None)
time.sleep(.3)
queued = ask("three")
sent("thread/queue/add")
read_by(typed, "tui-1")
until(lambda: pilot()["busy"] and pilot()["user_at"])
run("cancel", queued)
assert sent("thread/queue/delete")["queuedSubmissionId"] == "q1"
until(lambda: not pilot()["turn"])
assert not heard("turn/interrupt")
end(typed, "for the user")
until(lambda: not pilot()["busy"])

# What the user queued first is theirs, though Regent waits too.
typed = begin(None)
time.sleep(.3)
queued = ask("four")
row = sent("thread/queue/add", 2)
read_by(typed, "tui-2")
end(typed, "one of theirs")
typed = begin("tui-3")
end(typed, "another of theirs")
end(begin(row["clientUserMessageId"]), "fourth answer")
assert run("wait", queued, "--timeout", "9") == "fourth answer"

# A prompt can join a turn that the user started just before it.
typed = begin(None)
time.sleep(.3)
queued = ask("four and a half")
row = sent("thread/queue/add", 3)
read_by(typed, "tui-4")
read_by(typed, row["clientUserMessageId"])
end(typed, "both answered")
assert run("wait", queued, "--timeout", "9") == "both answered"

# It can also go out as a turn of its own, before Regent hears that the user started one. Codex joins the
# two and has no call to take one back, so cancelling Regent's leaves the user's turn alone.
for order in ("read, then cancelled", "cancelled, then read"):
    queued = ask(order)
    after += 1
    row = sent("turn/start", after)
    typed = begin("tui-" + order)
    until(lambda: pilot()["busy"] and pilot()["turn_origin"] == "human")
    if order.startswith("read"):
        read_by(typed, row["clientUserMessageId"])
        until(lambda: pilot()["begun"])
    run("cancel", queued)
    if order.startswith("cancelled"):
        time.sleep(.4)
        read_by(typed, row["clientUserMessageId"])
    until(lambda: not pilot()["turn"] and not pilot()["pending"])
    time.sleep(.3)
    assert pilot()["busy"] and pilot()["turn_origin"] == "human" and not heard("turn/interrupt"), order
    end(typed, "for the user, " + order)
    until(lambda: not pilot()["busy"])
    last = rows("turn")[-1]
    assert (last["status"], last["text"], last["message"]) == ("done", "for the user, " + order, ""), last
    assert state(queued) == "Cancelled"

# Codex can also read Regent's prompt and end the turn before the host hears either, so the cancel is
# still on its way to that turn. What Codex answered is the user's all the same.
for status in ("completed", "failed"):
    queued = ask("cancelled, then read at the " + status + " end")
    after += 1
    row = sent("turn/start", after)
    typed = begin("tui-late-" + status)
    until(lambda: pilot()["busy"] and pilot()["turn_origin"] == "human")
    run("cancel", queued)
    until(lambda: not pilot()["pending"])
    driver = pilot()["host"]
    os.kill(driver, signal.SIGSTOP)
    try:
        read_by(typed, row["clientUserMessageId"])
        end(typed, "late, for the user", status)
        told()
    finally:
        os.kill(driver, signal.SIGCONT)
    until(lambda: not pilot()["busy"] and not pilot()["turn"] and not pilot()["pending"])
    last = rows("turn")[-1]
    wanted = "done" if status == "completed" else "failed"
    assert (last["status"], last["text"], last["message"]) == (wanted, "late, for the user", ""), last
    assert state(queued) == "Cancelled" and pilot()["host"] == driver
    # The interruption went with that turn, and does not cut the next one.
    following = ask("after the " + status + " end")
    after += 1
    end(begin(sent("turn/start", after)["clientUserMessageId"]), "not cut")
    assert run("wait", following, "--timeout", "9") == "not cut" and not heard("turn/interrupt")

# Only a Message that says so stops such a turn.
queued = ask("joined again")
after += 1
row = sent("turn/start", after)
typed = begin("tui-now")
read_by(typed, row["clientUserMessageId"])
until(lambda: pilot()["begun"])
urgent = ask("urgent", "--now")
assert sent("turn/interrupt")["turnId"] == typed
end(typed, status="interrupted")
after += 1
end(begin(sent("turn/start", after)["clientUserMessageId"]), "urgent answer")
assert run("wait", urgent, "--timeout", "9") == "urgent answer"
after += 1
end(begin(sent("turn/start", after)["clientUserMessageId"]), "joined answer")
assert run("wait", queued, "--timeout", "9") == "joined answer"

# Codex can start a turn by itself. Nobody has spoken.
before = pilot()["user_at"]
turn = begin(None)
event("item/started", turnId=turn, item=dict(type="reasoning", id="r"))
until(lambda: pilot()["busy"])
assert pilot()["user_at"] == before and pilot()["turn_origin"] == "harness"
end(turn, "by itself")
until(lambda: not pilot()["busy"])

# Approvals say what is wanted. One from a subagent waits for the same person.
fifth = ask("five")
turn = begin(sent("turn/start", after + 1)["clientUserMessageId"])
event("item/started", turnId=turn, item=dict(type="fileChange", id="f1", status="inProgress", changes=[dict(path="/w/a.txt", kind=dict(type="add"), diff="")]))
event("item/fileChange/requestApproval", id=901, turnId=turn, itemId="f1", reason="outside the workspace")
event("item/commandExecution/requestApproval", id="sub", thread="t2", turnId="other", itemId="c1", command="make", cwd="/w")
until(lambda: len(pilot()["approvals"]) == 2)
change, command = pilot()["approvals"]
assert change["tool"] == "fileChange" and json.loads(change["detail"]) == dict(files=["/w/a.txt"], reason="outside the workspace")
assert command["tool"] == "command" and json.loads(command["detail"]) == dict(command="make", cwd="/w")
run("approve", change["id"], "--session")
run("deny", command["id"])
assert said(901) == dict(decision="acceptForSession") and said("sub") == dict(decision="decline")
event("item/permissions/requestApproval", id=902, turnId=turn, itemId="p", permissions=dict(network=None, fileSystem=dict(write=["/x"])))
until(lambda: pilot()["approvals"])
run("approve", pilot()["approvals"][0]["id"])
assert said(902) == dict(permissions=dict(fileSystem=dict(write=["/x"])), scope="turn")
event("item/commandExecution/requestApproval", id=903, turnId=turn, itemId="c2", command="ls", cwd="/w")
until(lambda: pilot()["approvals"])
event("serverRequest/resolved", requestId=903)
until(lambda: not pilot()["approvals"])

# Dialogs end at once when nobody can see them, and a human reads about them.
event("item/tool/requestUserInput", id=904, turnId=turn, itemId="d", questions=[dict(id="q", question="Which one?")])
assert "q" in said(904)["answers"]
event("mcpServer/elicitation/request", id=905, turnId=turn, serverName="db", message="Your name?", mode="form")
assert said(905)["action"] == "cancel"
event("item/tool/call", id=906, turnId=turn)
until(lambda: any(m.get("id") == 906 and m["error"]["code"] == -32601 for m in heard() if "error" in m))

# With a TUI they are the user's. Closing it brings back what they left, also from before.
event("item/commandExecution/requestApproval", id=909, turnId=turn, itemId="c0", command="early", cwd="/w")
until(lambda: pilot()["approvals"])
viewer = subprocess.Popen([cli, "attach", "pilot", "--here"], cwd=home, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    until(lambda: (codex / "tui").exists() and pilot()["attached"])
    time.sleep(.4)
    event("item/commandExecution/requestApproval", id=907, turnId=turn, itemId="c3", command="rm x", cwd="/w")
    event("item/tool/requestUserInput", id=908, turnId=turn, itemId="d", questions=[dict(id="q", question="Now?")])
    time.sleep(.6)
    assert not any("rm x" in a["detail"] for a in pilot()["approvals"]) and not any(m.get("id") in (907, 908, 909) for m in heard())
finally:
    (codex / "tui").unlink(missing_ok=True)
    viewer.wait(timeout=15)
def waiting(command):
    return [a["id"] for a in pilot()["approvals"] if command in a["detail"]]


until(lambda: waiting("rm x") and waiting("early"))
assert "q" in said(908)["answers"]
run("approve", waiting("rm x")[0])
run("deny", waiting("early")[-1])
assert said(907) == dict(decision="accept") and said(909) == dict(decision="decline")

# What they answered just before they closed it is settled, though the driver hears of both at once
# and Codex said much else first, and stopped for a moment before it said this.
event("item/commandExecution/requestApproval", id=910, turnId=turn, itemId="c4", command="late", cwd="/w")
until(lambda: waiting("late"))
viewer = subprocess.Popen([cli, "attach", "pilot", "--here"], cwd=home, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
until(lambda: (codex / "tui").exists() and pilot()["attached"])
time.sleep(.4)
event("item/commandExecution/requestApproval", id=911, turnId=turn, itemId="c5", command="latest", cwd="/w")
time.sleep(.4)
driver = pilot()["host"]
os.kill(driver, signal.SIGSTOP)
try:
    for _ in range(20):
        event("item/commandExecution/outputDelta", turnId=turn, itemId="c4", delta="x" * 50_000)
    tell(pause=.3)
    event("serverRequest/resolved", requestId=910)
    event("serverRequest/resolved", requestId=911)
    (codex / "tui").unlink()
    viewer.wait(timeout=15)
    time.sleep(.2)
finally:
    os.kill(driver, signal.SIGCONT)
time.sleep(.5)
until(lambda: not waiting("late"))
assert not [e for e in rows("approval") if e["status"] == "expired" and "late" in e["detail"]], rows("approval")
assert pilot()["host"] == driver

# A command that failed, or that never ran, is on record as such.
for call, how in (("ok", "completed"), ("bad", "failed"), ("no", "declined")):
    item = dict(type="commandExecution", id=call, command="ls")
    event("item/started", turnId=turn, item=dict(item, status="inProgress"))
    event("item/completed", turnId=turn, item=dict(item, status=how))
until(lambda: len(rows("tool-end")) == 3)
assert [(e["source"], e["text"]) for e in rows("tool-end")] == [("ok", "command"), ("bad", "tool failed"), ("no", "tool failed")], rows("tool-end")

# A failed turn keeps the error that Codex gave up on.
event("error", turnId=turn, willRetry=True, error=dict(message="again", codexErrorInfo=None))
event("error", turnId=turn, willRetry=False, error=dict(message="the model is gone", codexErrorInfo="badRequest"))
end(turn, status="failed", error=None)
until(lambda: state(fifth) == "Failed")
assert "the model is gone" in read("show", fifth)["reply"]

# A background terminal keeps an idle Thread's app-server, until it ends.
sixth = ask("six")
tell(answer="thread/backgroundTerminals/list", data=[dict(processId="1", itemId="i", command="serve", cwd="/w")])
end(begin(sent("turn/start", after + 2)["clientUserMessageId"]), "sixth answer")
assert run("wait", sixth, "--timeout", "9") == "sixth answer"
until(lambda: pilot()["background"])
tell(answer="thread/backgroundTerminals/list", data=[])
until(lambda: not pilot()["background"], seconds=9)

# An interrupt that arrives after the turn's end is no failure of the server.
tell(answer="turn/interrupt", error=dict(code=-32600, message="no active turn to interrupt"))
seventh = ask("seven")
turn = begin(sent("turn/start", after + 3)["clientUserMessageId"])
until(lambda: pilot()["begun"])
run("cancel", seventh)
sent("turn/interrupt")
end(turn, "finished anyway")
until(lambda: not pilot()["turn"])
assert pilot()["host"] == host and state(seventh) == "Cancelled"

# A prompt that Codex refuses is tried again, and fails when it never works. The server lives on.
tell(answer="turn/start", error=dict(code=-32600, message="refused by the fixture"))
time.sleep(.2)
eighth = ask("eight")
until(lambda: state(eighth) == "Failed")
assert any("refused by the fixture" in e["text"] for e in rows("activity"))
assert pilot()["host"] == host

# Nothing named a model, so Codex ran its own, and the Thread kept the one it reported.
assert all("model" not in m["params"] for m in heard("thread/start") + heard("turn/start"))
assert pilot()["model"] == "codex-default"
