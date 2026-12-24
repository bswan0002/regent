"""Spoken by the fake attached Claude: a channel that Claude refuses, and slow ones it does not."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).parent))
sys.argv[1:] = [sys.argv[1], Path(os.environ["REGENT_HOME"], "plugin-probe").read_text()[:-3].replace("_", "-")]
from plugin_channel import Channel, ask, claude_says, cli, hook, root, session, show, write  # noqa: E402

REFUSED = "skipped: channels feature is not currently available"


def waiter():
    """The hook that Claude runs in the background. This process stands for Claude."""
    child = subprocess.Popen([cli, "_rewake", str(os.getpid())], text=True, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    child.stdin.write(json.dumps(dict(session_id=session)))
    child.stdin.close()
    return child


def turn(request, prompt, n):
    hook("UserPromptSubmit", prompt_id=n, prompt=prompt)
    assert show()["begun"]
    hook("Stop", prompt_id=n, last_assistant_message="answer " + n)
    assert show(request)["reply"] == "answer " + n


def refused():
    channel, standby = Channel(session), waiter()
    first = ask("first")
    claude_says(REFUSED)
    assert standby.wait(timeout=8) == 2 and show()["idle_wake"] == "hook"
    channel.quiet(1)
    turn(first, standby.stderr.read(), "p1")
    # From now on hooks deliver, and the server still has its tools.
    standby = waiter()
    second = ask("second")
    assert standby.wait(timeout=8) == 2
    turn(second, standby.stderr.read(), "p2")
    assert not channel.threads().get("isError")
    channel.close()


def slow(said):
    """Claude took the push and is only slow. Silence is no refusal, however long."""
    channel, standby = Channel(session), waiter()
    if said:
        claude_says(said)
    first = ask("first")
    _, prompt = channel.push(seconds=12)
    channel.quiet(13)
    assert show()["idle_wake"] == "channel" and show()["turn"] == [first]
    if not said:
        # A refusal that comes after the push does not prove that the push was lost.
        claude_says(REFUSED)
        channel.quiet(2)
        assert standby.poll() is None and show()["turn"] == [first]
    turn(first, prompt, "p1")
    assert standby.wait(timeout=8) == 0 and not standby.stderr.read()
    channel.close()


write(type="system")
hook("SessionStart", source="startup")
probe = sys.argv[2]
{"plugin-declined": refused, "plugin-slow": lambda: slow("registered"), "plugin-unsaid": lambda: slow("")}[probe]()
(root / (probe.replace("-", "_") + "-passed")).touch()
