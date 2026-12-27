"""The Fleet tells Rex what needs the user through OSC 7501, and takes it back on
every way out. Read from a private PTY. No Rex session is involved."""
import base64
import re
import signal
from scratch import home, run, until
from terminal import Tui


def reports(t):
    out = []
    for body in re.findall(rb"\x1b\]7501;([^\x1b]*)\x1b\\", t.raw):
        pairs = dict(pair.split("=", 1) for pair in body.decode().split(":"))
        message = base64.b64decode(pairs.get("msg", "")).decode()
        out.append(" ".join(filter(None, [pairs["state"], pairs.get("kind"), pairs.get("app"), message])))
    return out


def expect(t, *states):
    t.check(lambda s: reports(s) == list(states))


one = "blocked question regent 1 needs you"
two = "blocked question regent 2 need you"
root = home / "scoped"
root.mkdir()
run("project", "add", str(root), "--name", "scoped")
run("new", "pilot", "-H", "none")
run("new", "inside", "-H", "none", cwd=root)
with Tui(cwd=home) as t:
    t.expect("pilot")
    assert reports(t) == [], reports(t)
    first = run("ask", "which?", actor="pilot")
    expect(t, one)
    second = run("ask", "and this?", actor="pilot")
    expect(t, one, two)
    # A lost daemon leaves the last report standing.
    run("daemon", "stop")
    t.expect("Lost connection")
    assert reports(t) == [one, two]
    t.send("r")
    t.check(lambda s: "Lost connection" not in s.text)
    run("answer", first, "a")
    run("answer", second, "b")
    t.check(lambda s: reports(s)[-1] == "clear")
    # Once clear, leaving has nothing to take back.
    count = len(reports(t))
assert len(reports(t)) == count

run("ask", "still open", actor="pilot")
# Another project's question is out of this view's scope.
with Tui(cwd=root) as t:
    t.expect("inside")
    t.pump(.4)
    assert reports(t) == [], reports(t)
    t.send("p", "pilot")
    expect(t, one)
for sent in [signal.SIGTERM, signal.SIGHUP]:
    t = Tui(cwd=home)
    try:
        expect(t, one)
        t.app.send_signal(sent)
        until(lambda: t.pump(.02) or t.app.poll() is not None)
        for _ in range(5):
            t.pump(.02)
        assert reports(t) == [one, "clear"], (sent, reports(t))
    finally:
        if t.app.poll() is None:
            t.app.kill()
            t.app.wait()
