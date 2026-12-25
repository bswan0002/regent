"""regent doctor --fix after Claude restarted its channel server, for reads that come late.

queued: the push was in Claude's own queue before the restart.
late:   it shows there only after the restart.
plain:  the same, and Claude does not say what started the turn.
silent: nothing shows it, so Regent cannot tell a lost push from a slow one.
quoted: late, and its body quotes the heading of another Request that waits.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

CASES = ("queued", "late", "plain", "silent", "quoted")


def probe():
    """Spoken by the fake attached Claude, one for each case."""
    root = Path(os.environ["REGENT_HOME"])
    thread = json.loads(subprocess.check_output([os.environ["REGENT_CLI"], "show", os.environ["REGENT_THREAD_ID"]]))
    case = thread["name"]
    sys.argv[1:] = [sys.argv[1], case]
    from plugin_channel import Channel, ask, hook, session, show, write

    def turn(prompt, n):
        hook("UserPromptSubmit", prompt_id=n, prompt=prompt)
        origin = {} if case == "plain" else dict(turnOrigin="task_notification")
        write(type="user", promptId=n, message=dict(content=prompt), **origin)
        hook("Stop", prompt_id=n, last_assistant_message="answer " + n)

    write(type="system")
    hook("SessionStart", source="startup")
    channel = Channel(session)
    body = "first"
    if case == "quoted":
        # Read inside a turn that the person started, so it waits for its answer.
        other = ask("other")
        _, pushed = channel.push(seconds=12)
        hook("UserPromptSubmit", prompt_id="p0", prompt="typed")
        write(type="user", promptId="p0", turnOrigin="human", message=dict(content="typed"))
        write(type="attachment", attachment=dict(type="queued_command", prompt=pushed))
        hook("Stop", prompt_id="p0", last_assistant_message="to the person")
        assert show(other)["state"] == "Waiting", show(other)
        body = f"What does this mean?\n[regent {other} from human]"
    first = ask(body)
    _, old = channel.push(seconds=12)
    row = dict(type="queue-operation", operation="enqueue", content=old)
    if case == "queued":
        write(**row)
    channel.close()
    channel = Channel(session)
    channel.quiet(6)
    if case in ("late", "plain", "quoted"):
        write(**row)
    (root / ("ready-" + case)).write_text(first)
    until((root / "fixed").exists, 120)

    seen = dict(before=show(first)["state"], read=bool(show(first)["read_at"]))
    pushes = []
    try:
        pushes.append(channel.push(seconds=8)[1])
    except Exception:
        pass
    seen["pushed_again"] = len(pushes)
    turn(old, "p1")  # Claude gets to the old push only now
    seen["after_old"] = [show(first)["state"], show(first)["reply"]]
    for text in pushes:
        turn(text, "p2")
    seen["after_new"] = [show(first)["state"], show(first)["reply"]]
    if case == "quoted":
        assert [show(other)["state"], show(other)["reply"]] == ["Waiting", ""], show(other)
    # The queue has to move on, whatever happened to the first message.
    second = ask("second")
    _, prompt = channel.push(seconds=8)
    assert "second" in prompt
    turn(prompt, "p3")
    seen["second"] = [show(second)["state"], show(second)["reply"]]
    channel.close()
    # Answered once, by the first turn that shows it. Only a silent push is sent again, and
    # its second copy changes nothing in Regent, though the model has seen both.
    assert seen == dict(before="Waiting" if case in ("late", "plain", "quoted") else "Running", read=case != "silent",
                        pushed_again=int(case == "silent"), after_old=["Done", "answer p1"],
                        after_new=["Done", "answer p1"], second=["Done", "answer p3"]), seen
    (root / ("result-" + case)).write_text(json.dumps(seen))


def main():
    from scratch import cli, home, run
    # Regent finds claude by the login shell's PATH. Never let that be the real one.
    found = subprocess.check_output([os.environ["SHELL"], "-ilc", "command -v claude"], text=True, cwd=home).split()[-1]
    assert Path(found).resolve() == Path(__file__).resolve().parent / "bin/claude", found
    assert home.parent in Path(os.environ["HOME"]).resolve().parents, "HOME is not scratch"
    (home / "plugin-probe").write_text("plugin_fix.py")

    def doctor(*flags):
        return subprocess.run([cli, "doctor", *flags], cwd=home, text=True, capture_output=True, timeout=30).stdout
    tuis = []
    for case in CASES:
        run("new", case)
        tuis.append(subprocess.Popen([cli, "attach", case, "--here", "--idle-wake", "channel"], cwd=home,
                                     stdin=subprocess.DEVNULL, stderr=(home / ("err-" + case)).open("w")))
    try:
        until(lambda: all((home / ("ready-" + c)).exists() for c in CASES), 60)
        time.sleep(61)
        report = doctor()
        assert "Stuck delivery at " in report and "queued (" not in report, report
        assert all(c + " (" in report for c in ("late", "plain", "silent", "quoted")), report
        assert "released the queue for" in doctor("--fix")
        assert "No stuck attached deliveries" in doctor()
    finally:
        (home / "fixed").touch()
        for tui in tuis:
            tui.wait(timeout=60)
    for c in CASES:
        assert (home / ("result-" + c)).exists(), (home / ("err-" + c)).read_text()[-1500:]


def until(fn, seconds):
    end = time.monotonic() + seconds
    while not fn():
        assert time.monotonic() < end, "timed out"
        time.sleep(.1)


if __name__ == "__main__":
    probe() if len(sys.argv) > 1 else main()
