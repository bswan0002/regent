"""A TUI's side of the handoff, spoken by this test with its own lease and pid."""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from scratch import cli, home, read, run, until


class Lease:
    """What the wrapper, Claude's hooks and its channel say while a TUI has the Thread."""

    def __init__(self, name, *args):
        self.name = name
        ticket = json.loads(run("_seize", name, *args))
        self.env = dict(REGENT_THREAD_ID=ticket["id"], REGENT_RUN=ticket["lease"], REGENT_ATTACHED="1")
        self.opened = json.loads(until(lambda: self.call("_opening")))
        self.tui = subprocess.Popen(["sleep", "120"])
        self.call("_begin", str(self.tui.pid))
        self.session = read("show", name)["session"]
        assert read("show", name)["attached"]

    def call(self, *words, data=None):
        return run(*words, env=self.env, data=data)

    def hook(self, event, **fields):
        return self.call("_hook", event, data=json.dumps(dict(session_id=self.session, **fields)))

    def crash(self):
        """No SessionEnd and no word from the wrapper: the daemon finds the pid gone."""
        self.tui.kill()
        self.tui.wait()
        until(lambda: not read("show", self.name)["attached"], 15)

    def leave(self):
        self.tui.kill()
        self.tui.wait()
        self.call("_leave")

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if self.tui.poll() is None:
            self.tui.kill()
            self.tui.wait()


class Proxy:
    """Another private home whose socket forwards to the daemon and can lose one delivery."""

    def __init__(self):
        self.dir = tempfile.TemporaryDirectory(dir="/tmp", prefix="rgt-handoff-")
        self.lost = []
        self.lose = threading.Event()
        self.done = threading.Event()
        self.server = socket.socket(socket.AF_UNIX)
        self.server.bind(self.dir.name + "/api.sock")
        self.server.listen()
        self.server.settimeout(.1)
        self.worker = threading.Thread(target=self.forward, daemon=True)
        self.worker.start()

    @staticmethod
    def frame(conn):
        data = bytearray()
        while not data.endswith(b"\n"):
            block = conn.recv(65536)
            if not block:
                break
            data.extend(block)
        return bytes(data)

    def forward(self):
        endpoint = home / "endpoint"
        path = endpoint.read_text() if endpoint.exists() else str(home / "api.sock")
        while not self.done.is_set():
            try:
                client, _ = self.server.accept()
            except TimeoutError:
                continue
            with client, socket.socket(socket.AF_UNIX) as daemon:
                client.settimeout(10)
                request = self.frame(client)
                daemon.connect(path)
                daemon.sendall(request)
                answer = self.frame(daemon)
                words = json.loads(request)["words"]
                if self.lose.is_set() and words[:1] == ["_deliver"] and json.loads(answer).get("output"):
                    self.lose.clear()
                    self.lost.append(json.loads(answer)["output"])
                    continue
                client.sendall(answer)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.done.set()
        self.worker.join()
        self.server.close()
        self.dir.cleanup()


def prompts(name):
    return (home / ("prompts-" + name)).read_text().split("\n----\n")[:-1]


def turns(name):
    rows = read("history", name)["rows"]
    return [(e["source"], e["status"]) for e in rows if e["event"] == "turn"]


def born(name, *args):
    run("new", name, *args)
    run("send", name, "first", "--wait")


def lost_push():
    """The daemon claimed a delivery, and the answer that carried it never arrived."""
    born("pilot")
    with Proxy() as proxy, Lease("pilot", "--idle-wake", "channel") as tui:
        channel = subprocess.Popen([cli, "_channel"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                   env=dict(os.environ, **tui.env, REGENT_HOME=proxy.dir.name))
        try:
            proxy.lose.set()
            mid = run("send", "pilot", "lost once", "--ask")
            behind = run("send", "pilot", "next in line", "--ask")
            pushes = []

            def read_pushes():
                for line in channel.stdout:
                    pushes.append(json.loads(line)["params"])

            threading.Thread(target=read_pushes, daemon=True).start()
            channel.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
            channel.stdin.flush()
            until(lambda: pushes)
            first = json.loads(proxy.lost[0])
            assert first["id"] == pushes[0]["meta"]["id"] and first["prompt"] == pushes[0]["content"]
            assert "lost once" in first["prompt"] and "next in line" not in first["prompt"]
            time.sleep(1)
            waiting = read("show", behind)
            assert len(pushes) == 1 and waiting["state"] == "Queued" and waiting["deliveries"] == 0
            for at, (message, text) in enumerate([(mid, "lost once"), (behind, "next in line")]):
                until(lambda: len(pushes) > at)
                assert text in pushes[at]["content"]
                tui.hook("UserPromptSubmit", prompt=pushes[at]["content"], prompt_id=text)
                tui.hook("Stop", last_assistant_message="got " + text, prompt_id=text)
                assert run("wait", message, "--timeout", "3") == "got " + text
                assert read("show", message)["deliveries"] == 1
            time.sleep(1)
            assert len(pushes) == 2 and len(proxy.lost) == 1
        finally:
            channel.stdin.close()
            channel.wait(5)


def waiter():
    """A hook outlives an answer that brought no delivery but changed what waits."""
    born("pilot", "--wake-budget", "1")
    run("new", "visitor", "-H", "none")
    with Proxy() as proxy, Lease("pilot", "--idle-wake", "hook") as tui:
        def rewake():
            hook = subprocess.Popen([cli, "_rewake", str(os.getpid())], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    text=True, env=dict(os.environ, **tui.env, REGENT_HOME=proxy.dir.name))
            hook.stdin.write(json.dumps(dict(session_id=tui.session)))
            hook.stdin.close()
            hooks.append(hook)
            until(lambda: read("show", "pilot")["waiter"] == hook.pid)
            return hook

        hooks = []
        try:
            spent = run("send", "pilot", "takes the wake", "--ask", actor="visitor")
            later = run("send", "pilot", "no wake left", "--ask", actor="visitor")
            first = rewake()
            assert first.wait(12) == 2
            tui.hook("UserPromptSubmit", prompt=first.stderr.read(), prompt_id="p1")
            tui.hook("Stop", last_assistant_message="one", prompt_id="p1")
            assert read("show", spent)["state"] == "Done" and not read("show", later)["held"]
            # The waiter's own question marks the second one held, and gets nothing.
            second = rewake()
            until(lambda: read("show", later)["held"])
            proxy.lose.set()
            run("budget", "pilot", "--reset")
            assert second.wait(12) == 2
            assert "no wake left" in second.stderr.read() and proxy.lost
            assert read("show", later)["deliveries"] == 1
        finally:
            for hook in hooks:
                if hook.poll() is None:
                    hook.kill()
                    hook.wait()


def closed():
    """What a TUI leaves unfinished goes on headless, whoever started it."""
    born("pilot")
    with Lease("pilot") as tui:
        tui.hook("UserPromptSubmit", prompt="refactor it", prompt_id="p1")
        later = run("send", "pilot", "waited", "--ask")
        # A closed terminal: Claude reports the end of its session, never of its turn.
        tui.hook("SessionEnd", reason="other", prompt_id="p1")
        assert read("show", "pilot")["busy"]
        tui.leave()
    assert "waited" in run("wait", later, "--timeout", "10")
    first, resumed, waited = prompts("pilot")
    assert "Continue where you left off" in resumed and "waited" not in resumed and "waited" in waited
    assert ("human", "interrupted") in turns("pilot"), turns("pilot")
    with Lease("pilot", "--idle-wake", "channel") as tui:
        mid = run("send", "pilot", "served in the TUI", "--ask")
        delivery = json.loads(until(lambda: deliver(tui)))
        tui.hook("UserPromptSubmit", prompt=delivery["prompt"], prompt_id="p2")
        tui.hook("SessionEnd", reason="other", prompt_id="p2")
        tui.crash()
    run("wait", mid, "--timeout", "10")
    assert "earlier input is already in this session" in prompts("pilot")[-1]
    assert read("show", mid)["state"] == "Done"
    # Between turns there is nothing to go on with.
    count = len(prompts("pilot"))
    with Lease("pilot") as tui:
        tui.hook("UserPromptSubmit", prompt="quick", prompt_id="p3")
        tui.hook("Stop", last_assistant_message="done", prompt_id="p3")
        tui.hook("SessionEnd", reason="prompt_input_exit")
        tui.leave()
    run("daemon", "restart")
    assert len(prompts("pilot")) == count and not read("show", "pilot")["busy"]


def deliver(tui):
    """Claim as whichever process the daemon last heard was waiting."""
    run_env = dict(os.environ, **tui.env)
    waiting = subprocess.run([cli, "_deliver"], env=run_env, capture_output=True, text=True, timeout=10)
    return waiting.stdout.strip()


def stopped():
    """Esc in pi keeps what waits until the person speaks to it."""
    run("new", "pilot", "-H", "pi")
    run("send", "pilot", "first", "--wait")
    run("new", "visitor", "-H", "none")
    with Lease("pilot") as tui:
        tui.hook("UserPromptSubmit", prompt="mine")
        note = run("send", "pilot", "for later", actor="visitor")
        tui.hook("Interrupt")
        assert not deliver(tui)
        tui.leave()
    run("daemon", "restart")
    assert read("show", note)["state"] == "Queued" and not read("show", "pilot")["busy"]
    run("send", "pilot", "go on", "--wait")
    until(lambda: read("show", note)["state"] == "Done")


def approval():
    """An attach does not wait for a call that itself waits for a person."""
    born("pilot")
    mid = run("send", "pilot", "need approval test tool boundary", "--ask")
    call, = until(lambda: read("_inbox")["approvals"])
    until(lambda: read("show", "pilot")["using_tool"])
    start = time.monotonic()
    with Lease("pilot", "--idle-wake", "channel") as tui:
        took = time.monotonic() - start
        assert took < 5, took
        shown = read("_inbox")
        assert not shown["approvals"], shown["approvals"]
        assert not [i for i in shown["items"] if i["kind"].startswith("approval")], shown["items"]
        assert "not pending" in run("approve", call["id"], fail=True)
        delivery = json.loads(until(lambda: deliver(tui)))
        assert "cut off before it finished" in delivery["prompt"], delivery["prompt"]
        tui.hook("UserPromptSubmit", prompt=delivery["prompt"], prompt_id="p1")
        tui.hook("Stop", last_assistant_message="asked here", prompt_id="p1")
        assert run("wait", mid, "--timeout", "3") == "asked here"
        assert not [i for i in read("_inbox")["items"] if i["kind"].startswith("approval")]


def stored(text):
    """Files of the scratch store that hold this text. Names only."""
    return sorted(str(p.relative_to(home)) for p in home.rglob("*") if p.is_file() and text.encode() in p.read_bytes())


def environment():
    """A harness gets the daemon's environment. The store, its WAL and the logs never do."""
    # What e2e.sh lets in, sets or the shell adds. A new name here needs a reason.
    known = {"PATH", "HOME", "TMPDIR", "LANG", "TERM", "SHELL", "R", "PWD", "OLDPWD", "SHLVL", "_", "CODEX_HOME",
             "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "__CF_USER_TEXT_ENCODING"}
    extra = {k for k in os.environ if k not in known and not k.startswith(("REGENT_", "TEST_", "XDG_", "GIT_", "LC_"))}
    assert not extra, sorted(extra)
    canary = "canary-" + uuid.uuid4().hex
    os.environ["HANDOFF_CANARY"] = canary
    born("pilot")
    with Lease("pilot") as tui:
        assert "HANDOFF_CANARY=" + canary in tui.opened["env"]
        tui.leave()
    assert not stored(canary), stored(canary)
    (home / "launch-check").touch()
    run("attach", "pilot", "--here", env=dict(TERM="xterm-256color"))
    assert (home / "launch-result").exists() and not stored(canary), stored(canary)


if __name__ == "__main__":
    dict(environment=environment, approval=approval, lost=lost_push, waiter=waiter, closed=closed, stopped=stopped)[sys.argv[1]]()
