"""Spoken by the fake attached Claude: the channel server as Claude runs it."""
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time
import uuid

root = Path(os.environ["REGENT_HOME"])
assert root.parent.name.startswith("regent-e2e.")
session, other = sys.argv[1], str(uuid.uuid4())
cli = os.environ["REGENT_CLI"]
NAME = (sys.argv[2:] or ["plugin-channel"])[0]
launch = str(Path(os.environ["CLAUDE_PLUGIN_ROOT"]) / "hooks/launch.sh")
# The probe holds the Thread's launch. Its requests come from a person's shell.
LAUNCH = ("REGENT_THREAD_ID", "REGENT_RUN", "REGENT_AGENT", "REGENT_ATTACHED", "REGENT_CLAUDE_WAKE", "REGENT_CLI")
human = {k: v for k, v in os.environ.items() if k not in LAUNCH}


class Channel:
    def __init__(self, sid):
        self.child = subprocess.Popen(["sh", launch, "channel"], text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      env=dict(os.environ, CLAUDE_CODE_SESSION_ID=sid))
        self.pushes, self.answers = queue.Queue(), queue.Queue()
        threading.Thread(target=self.read, daemon=True).start()
        hello = self.call("initialize", protocolVersion="2025-06-18")
        assert hello["capabilities"]["experimental"] == {"claude/channel": {}}
        self.write(method="notifications/initialized")

    def read(self):
        for line in self.child.stdout:
            message = json.loads(line)
            (self.pushes if message.get("method") == "notifications/claude/channel" else self.answers).put(message)

    def write(self, **message):
        self.child.stdin.write(json.dumps(dict(jsonrpc="2.0", **message)) + "\n")
        self.child.stdin.flush()

    def call(self, method, **params):
        self.write(id=1, method=method, params=params)
        return self.answers.get(timeout=8)["result"]

    def threads(self):
        return self.call("tools/call", name="regent_threads", arguments={})

    def push(self, seconds=8):
        params = self.pushes.get(timeout=seconds)["params"]
        return params["meta"]["id"], f'<channel source="plugin:regent:regent" id="{params["meta"]["id"]}">\n{params["content"]}\n</channel>'

    def quiet(self, seconds):
        try:
            raise AssertionError(self.pushes.get(timeout=seconds))
        except queue.Empty:
            pass

    def close(self):
        self.child.stdin.close()
        self.child.wait(timeout=8)


def hook(event, sid=session, **fields):
    return subprocess.check_output(["sh", launch, event], text=True, timeout=8,
                                   input=json.dumps(dict(session_id=sid, **fields)))


def regent(*args):
    return subprocess.check_output([cli, *args], text=True, env=human, timeout=15).strip()


def show(name=NAME):
    return json.loads(regent("show", name))


def claude_says(text, sid=session):
    """Claude's own log of this server, as 2.1.357 writes it."""
    key = "".join(c if c.isascii() and c.isalnum() else "-" for c in os.path.realpath("."))
    caches = Path(os.environ["HOME"]) / "Library/Caches"
    base = caches if caches.exists() else Path(os.environ.get("XDG_CACHE_HOME") or Path(os.environ["HOME"]) / ".cache")
    folder = base / "claude-cli-nodejs" / key / "mcp-logs-plugin-regent-regent"
    assert root.parent in folder.parents
    folder.mkdir(parents=True, exist_ok=True)
    now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".999Z"
    with (folder / "log.jsonl").open("a") as out:
        out.write(json.dumps(dict(debug="Channel notifications " + text, sessionId=sid, timestamp=now)) + "\n")


def ask(text):
    return regent("send", NAME, text, "--ask")


def write(**row):
    path = Path(show()["transcript"])
    assert root in path.parents
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as out:
        out.write(json.dumps(row) + "\n")


def main():
    write(type="system")
    hook("SessionStart", source="startup")

    # A nested claude inherits the launch. It can neither take a message nor speak as the Thread.
    nested = Channel(other)
    first = ask("first")
    nested.quiet(1.2)
    assert nested.threads()["isError"]
    nested.close()

    # Claude can still read what a lost server pushed, so the next one does not push it again.
    mine = Channel(session)
    _, prompt = mine.push()
    mine.close()
    mine = Channel(session)
    mine.quiet(12)
    assert "first" in prompt and show()["turn"] == [first] and not show(first)["read_at"]
    hook("UserPromptSubmit", prompt_id="p1", prompt=prompt)
    assert show()["begun"]
    hook("Stop", prompt_id="p1", last_assistant_message="answered")
    assert show(first)["reply"] == "answered"

    # Claude took this one into a turn that the person had just started.
    second = ask("second")
    receipt, prompt = mine.push()
    hook("UserPromptSubmit", prompt_id="p2", prompt="typed")
    write(type="user", promptId="p2", turnOrigin="human", message=dict(content="typed"))
    write(type="attachment", attachment=dict(type="queued_command", prompt=prompt))
    hook("Stop", prompt_id="p2", last_assistant_message="to the person")
    assert show(second)["state"] == "Waiting" and show(second)["read_at"] and not show()["turn"]
    mine.quiet(.8)

    # A wakeup reads like a typed prompt until the transcript says otherwise, and may answer.
    hook("UserPromptSubmit", prompt_id="p3", prompt="check again")
    write(type="user", promptId="p3", turnOrigin="scheduled", message=dict(content="check again"))
    hook("Stop", prompt_id="p3", last_assistant_message="from the wakeup")
    assert show(second)["reply"] == "from the wakeup"

    # The server outlives /clear with its old session id.
    hook("SessionEnd", reason="clear")
    hook("SessionStart", other, source="clear")
    assert show()["session"] == other and not mine.threads()["isError"]
    third = ask("third")
    _, prompt = mine.push()
    hook("UserPromptSubmit", other, prompt_id="p4", prompt=prompt)
    hook("Stop", other, prompt_id="p4", last_assistant_message="after clear")
    assert show(third)["reply"] == "after clear"
    mine.close()

    # It ends with Claude even while something else holds its input open.
    hold, keep = os.pipe()
    pid = int(subprocess.check_output(["sh", "-c", f'exec 3<&{hold}; sh "$0" channel <&3 >/dev/null & echo $!; sleep .3', launch],
                                      pass_fds=[hold], timeout=5))
    deadline = time.monotonic() + 8
    while True:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            break
        assert time.monotonic() < deadline, "the channel server outlived Claude"
        time.sleep(.1)
    os.close(hold)
    os.close(keep)
    (root / "plugin_channel-passed").touch()


if __name__ == "__main__":
    main()
