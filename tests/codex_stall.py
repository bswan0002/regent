"""Codex took a prompt and starts no turn for it. Whatever waits for that must hold up nothing else."""
from contextlib import contextmanager
import json
import os
import signal
import subprocess
import sys
import time
from codex_double import ask, begin, codex, end, event, heard, pilot, read_by, said, sent, state, tell
from scratch import cli, home, read, run, until


def quick(what, seconds=6):
    """Nothing here may wait for Codex, so a slow answer is a failure."""
    start = time.monotonic()
    value = until(what, seconds)
    print(f"  {time.monotonic() - start:.1f} s", flush=True)
    return value


def stuck(text):
    """A Request that Codex accepted and shows no turn for, then a steer for that turn."""
    starts = len(heard("turn/start"))
    request = ask(text)
    prompt = sent("turn/start", starts + 1)
    note = run("send", "pilot", "--mode", "steer", "also " + text)
    time.sleep(.4)
    assert state(request) == "Running" and not pilot()["begun"]
    assert state(note) == "Queued" and read("show", note)["deliveries"] == 0, "it was handed over with no turn to join"
    return request, note, prompt


def warm():
    """A first turn, so that Codex runs."""
    first = ask("warm up")
    end(begin(sent("turn/start")["clientUserMessageId"]), "warm")
    assert run("wait", first, "--timeout", "9") == "warm"
    until(lambda: not pilot()["busy"])


def behind(text, client):
    """The person starts a turn just as Regent sends a prompt, which waits in Codex's queue behind it. Then a steer."""
    typed = begin(None)
    time.sleep(.3)
    request = ask(text)
    row = sent("thread/queue/add")
    time.sleep(.3)
    read_by(typed, client)
    until(lambda: pilot()["busy"] and pilot()["turn_origin"] == "human")
    note = run("send", "pilot", "--mode", "steer", "also " + text)
    time.sleep(.4)
    assert state(note) == "Queued" and not pilot()["pending"] and not heard("turn/steer")
    return typed, request, row, note


def answers(texts, starts):
    """Codex now runs every turn it is given, until each text was read."""
    seen = []
    while any(sum(t in body for body in seen) == 0 for t in texts):
        prompt = sent("turn/start", starts + len(seen) + 1)
        seen.append(json.dumps(prompt["input"]))
        end(begin(prompt["clientUserMessageId"]), f"answer {len(seen)}")
    time.sleep(.5)
    assert len(heard("turn/start")) == starts + len(seen), "a prompt came twice"
    return seen


def stopped():
    """A stop."""
    request, note, _ = stuck("first job")
    host = pilot()["host"]
    run("stop", "pilot")
    quick(lambda: not pilot()["host"])
    assert state(request) == "Cancelled"
    # A stop keeps ordinary mail for the next time the person wakes the Thread.
    starts = len(heard("turn/start"))
    later = ask("after the stop")
    seen = answers(["after the stop"], starts)
    assert run("wait", later, "--timeout", "9").startswith("answer")
    assert not any("first job" in s.replace("also first job", "") for s in seen), seen
    until(lambda: state(note) in ("Done", "Cancelled"))


def daemon_stopped():
    """A daemon that stops."""
    request, note, _ = stuck("second job")
    starts = len(heard("turn/start"))
    begun = time.monotonic()
    assert subprocess.run([cli, "daemon", "stop"], cwd=home, timeout=30).returncode == 0, "the host never closed"
    assert time.monotonic() - begun < 8
    run("list")
    seen = answers(["second job", "also second job"], starts)
    assert run("wait", request, "--timeout", "9").startswith("answer")
    until(lambda: state(note) == "Done")
    assert sum("also second job" in s for s in seen) == 1, seen


def interrupted():
    """An interrupt before the start."""
    request, note, prompt = stuck("third job")
    urgent = ask("urgent job", "--now")
    time.sleep(.4)
    assert not heard("turn/interrupt")
    starts = len(heard("turn/start"))
    turn = begin(prompt["clientUserMessageId"])
    assert sent("turn/interrupt")["turnId"] == turn
    end(turn, status="interrupted")
    seen = answers(["urgent job", "third job", "also third job"], starts)
    assert "urgent job" in seen[0], seen
    for mid in (request, urgent):
        assert run("wait", mid, "--timeout", "9").startswith("answer")
    until(lambda: state(note) == "Done")


def approval():
    """An approval in the person's turn, while a prompt and a steer wait behind it."""
    warm()
    starts = len(heard("turn/start"))
    typed, queued, row, note = behind("fourth job", "tui-1")
    event("item/commandExecution/requestApproval", id=950, turnId=typed, itemId="c", command="make", cwd="/w")
    run("approve", quick(lambda: pilot()["approvals"])[0]["id"])
    assert quick(lambda: said(950))["decision"] == "accept"
    end(typed, "for the person")
    end(begin(row["clientUserMessageId"]), "fourth answer")
    assert run("wait", queued, "--timeout", "9") == "fourth answer"
    answers(["also fourth job"], starts)
    until(lambda: state(note) == "Done")


def closed_tui():
    """The same, asked in a TUI that the person then closes."""
    warm()
    viewer = subprocess.Popen([cli, "attach", "pilot", "--here"], cwd=home, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    until(lambda: (codex / "tui").exists() and pilot()["attached"])
    typed, queued, row, note = behind("seventh job", "tui-4")
    event("item/commandExecution/requestApproval", id=952, turnId=typed, itemId="c", command="make", cwd="/w")
    time.sleep(.4)
    (codex / "tui").unlink()
    viewer.wait(timeout=15)
    run("approve", quick(lambda: pilot()["approvals"])[0]["id"])
    assert quick(lambda: said(952))["decision"] == "accept"
    starts = len(heard("turn/start"))
    end(typed, "for the person")
    end(begin(row["clientUserMessageId"]), "seventh answer")
    assert run("wait", queued, "--timeout", "9") == "seventh answer"
    answers(["also seventh job"], starts)
    until(lambda: state(note) == "Done")


def read_once():
    """The queued prompt and the steer are each read once, also when the daemon restarts between them."""
    warm()
    host = pilot()["host"]
    typed, queued, row, note = behind("eighth job", "tui-5")
    run("daemon", "restart")
    end(typed, "for the person")
    turn = begin(row["clientUserMessageId"])
    params = sent("turn/steer")
    assert params["expectedTurnId"] == turn and "also eighth job" in json.dumps(params)
    read_by(turn, params["clientUserMessageId"])
    end(turn, "eighth answer")
    assert run("wait", queued, "--timeout", "9") == "eighth answer"
    until(lambda: state(note) == "Done")
    time.sleep(.6)
    shown = read("show", note)
    assert shown["deliveries"] == 1 and shown["verdict"] == "read" and pilot()["host"] == host, shown
    assert len(heard("turn/start")) == len(heard("thread/queue/add")) == len(heard("turn/steer")) == 1


def cancelled_alone():
    """A cancel before the start, with nothing else on its way. Then the daemon stops."""
    warm()
    request = ask("ninth job")
    sent("turn/start", 2)
    time.sleep(.3)
    run("cancel", request)
    quick(lambda: not pilot()["pending"])
    begun = time.monotonic()
    assert subprocess.run([cli, "daemon", "stop"], cwd=home, timeout=30).returncode == 0, "the host never closed"
    assert time.monotonic() - begun < 8
    later = ask("after the cancel")
    prompt = sent("turn/start", 3)
    assert "after the cancel" in json.dumps(prompt) and "ninth job" not in json.dumps(prompt), prompt
    end(begin(prompt["clientUserMessageId"]), "later answer")
    assert run("wait", later, "--timeout", "9") == "later answer" and state(request) == "Cancelled"


@contextmanager
def at_once():
    """The host hears what happens in here all together, and not one by one."""
    host = pilot()["host"]
    os.kill(host, signal.SIGSTOP)
    try:
        yield
        time.sleep(.3)
    finally:
        os.kill(host, signal.SIGCONT)


def only_once(old, new, text, starts):
    """The cancel of the old Request leaves the new one alone: one prompt, no interrupt, one answer."""
    prompt = sent("turn/start", starts + 1)
    assert text in json.dumps(prompt), prompt
    turn = begin(prompt["clientUserMessageId"])
    time.sleep(1)
    assert not [m for m in heard("turn/interrupt") if m["params"]["turnId"] == turn], "the old interrupt hit the next turn"
    end(turn, "new answer")
    assert run("wait", new, "--timeout", "9") == "new answer"
    time.sleep(.6)
    handed = [m for m in heard("turn/start") + heard("turn/steer") + heard("thread/queue/add") if text in json.dumps(m)]
    assert len(handed) == 1, f"the next Request came {len(handed)} times"
    shown = read("show", new)
    assert shown["deliveries"] == 1 and shown["state"] == "Done" and state(old) == "Cancelled", shown


def cancelled_early(text, **answer):
    """A Request that is cancelled before its turn, and the next one behind it."""
    warm()
    if answer:
        tell(answer="turn/start", **answer)
        time.sleep(.2)
    old = ask("old " + text)
    prompt = sent("turn/start", 2)
    time.sleep(.3)
    run("cancel", old)
    quick(lambda: not pilot()["pending"])
    new = ask("new " + text)
    time.sleep(.3)
    assert len(heard("turn/start")) == 2
    return old, new, prompt["clientUserMessageId"]


def ended():
    """A cancelled turn that starts and ends before the host can interrupt it."""
    old, new, client = cancelled_early("tenth job")
    with at_once():
        end(begin(client), "old answer")
    only_once(old, new, "new tenth job", 2)


def failed():
    """The same, with a turn that fails."""
    old, new, client = cancelled_early("eleventh job")
    with at_once():
        end(begin(client), status="failed", error=dict(message="model error"))
    only_once(old, new, "new eleventh job", 2)


def taken_back():
    """A cancelled prompt that Codex takes out of its queue as the person's turn ends."""
    warm()
    typed = begin(None)
    time.sleep(.3)
    old = ask("old twelfth job")
    sent("thread/queue/add")
    read_by(typed, "tui-6")
    until(lambda: pilot()["busy"] and pilot()["turn_origin"] == "human")
    tell(answer="thread/queue/delete", hold=True)
    time.sleep(.2)
    run("cancel", old)
    sent("thread/queue/delete")
    new = ask("new twelfth job")
    time.sleep(.3)
    with at_once():
        tell(send=dict(id=heard("thread/queue/delete")[-1]["id"], result=dict(deleted=True)))
        end(typed, "for the person")
    tell(answer="thread/queue/delete", deleted=True)
    only_once(old, new, "new twelfth job", 1)


def refused():
    """A cancelled prompt that Codex refuses."""
    old, new, _ = cancelled_early("thirteenth job", hold=True)
    tell(answer="turn/start", turn=dict(id="u1"))
    time.sleep(.2)
    with at_once():
        tell(send=dict(id=heard("turn/start")[-1]["id"], error=dict(code=-32600, message="not now")))
    only_once(old, new, "new thirteenth job", 2)


def refused_behind():
    """A cancelled prompt that Codex refuses as the person's turn ends."""
    warm()
    typed = begin(None)
    time.sleep(.3)
    tell(answer="thread/queue/add", hold=True)
    time.sleep(.2)
    old = ask("old fourteenth job")
    sent("thread/queue/add")
    read_by(typed, "tui-7")
    until(lambda: pilot()["busy"] and pilot()["turn_origin"] == "human")
    run("cancel", old)
    quick(lambda: not pilot()["pending"])
    new = ask("new fourteenth job")
    time.sleep(.3)
    with at_once():
        tell(send=dict(id=heard("thread/queue/add")[-1]["id"], error=dict(code=-32600, message="not now")))
        end(typed, "for the person")
    tell(answer="thread/queue/add", queuedSubmission=dict(id="q1"))
    only_once(old, new, "new fourteenth job", 1)


def begun_first():
    """An interrupt that finds the queued prompt already begun."""
    warm()
    typed = begin(None)
    time.sleep(.3)
    request = ask("sixth job")
    row = sent("thread/queue/add")
    read_by(typed, "tui-3")
    until(lambda: pilot()["busy"] and pilot()["turn_origin"] == "human")
    tell(answer="thread/queue/delete", deleted=False, then=dict(deleted=True))
    time.sleep(.2)
    urgent = ask("urgent sixth", "--now")
    sent("thread/queue/delete" if not heard("turn/interrupt") else "turn/interrupt")
    end(typed, "for the person")
    turn = begin(row["clientUserMessageId"])
    assert until(lambda: [m for m in heard("turn/interrupt") if m["params"]["turnId"] == turn])
    end(turn, status="interrupted")
    seen = answers(["urgent sixth", "sixth job"], 1)
    assert "urgent sixth" in seen[0], seen
    for mid in (request, urgent):
        assert run("wait", mid, "--timeout", "9").startswith("answer")


def cancelled():
    """A cancel while the prompt is on its way."""
    starts = len(heard("turn/start"))
    request, note, prompt = stuck("fifth job")
    typed = begin("tui-2")
    until(lambda: pilot()["busy"] and pilot()["turn_origin"] == "human")
    run("cancel", request)
    event("item/commandExecution/requestApproval", id=951, turnId=typed, itemId="c", command="make", cwd="/w")
    approval = quick(lambda: pilot()["approvals"])[0]["id"]
    run("deny", approval)
    assert quick(lambda: said(951))["decision"] == "decline"
    assert not pilot()["trouble"]
    run("stop", "pilot")
    quick(lambda: not pilot()["host"])


if __name__ == "__main__":
    # Each group has a store of its own. The last one leaves its steer in the inbox, as a stop does.
    groups = dict(closed=[stopped, daemon_stopped, closed_tui, cancelled_alone], queued=[interrupted, approval, read_once, begun_first],
                  early=[ended, failed, taken_back], late=[refused, refused_behind, cancelled])
    cases = [case for name in sys.argv[1:] or groups for case in groups.get(name) or [globals()[name]]]
    run("new", "pilot", "-H", "codex", "--permission-mode", "manual")
    try:
        for case in cases:
            print(case.__doc__, flush=True)
            (codex / "heard").unlink(missing_ok=True)
            case()
            until(lambda: not pilot()["turn"] and not pilot()["busy"])
    finally:
        # A build that holds the close would otherwise leave its host behind.
        for prompt in heard("turn/start")[-2:] + heard("thread/queue/add")[-1:]:
            end(begin(prompt["params"]["clientUserMessageId"]))
        run("stop", "pilot")
