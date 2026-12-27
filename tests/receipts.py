"""An RPC process dies on both sides of pi's durable write, before the echo."""
from pathlib import Path
from scratch import config, home, read, run, until

config.mkdir(exist_ok=True)
(config / "config.toml").write_text("headless_idle_timeout_seconds=1\n")
run("new", "pilot", "-H", "pi")


def show():
    return read("show", "pilot")


for mode in ("read", "unread", "ambiguous"):
    (home / ("exit-" + mode)).touch()
    mid = run("send", "pilot", "--ask", "one delivery")
    text = run("wait", mid, "--timeout", "12")
    assert ("one delivery" in text) == (mode != "read"), (mode, text[:300])
    assert ("Possible repeat" in text) == (mode == "ambiguous"), (mode, text[:300])
    assert ("Continue where" in text) == (mode == "read"), (mode, text[:300])
    item = read("show", mid)
    assert item["deliveries"] == 2 and item["read_at"] and item["verdict"] == "read", item["verdict"]

assert "previous" in run("send", "pilot", "--wait", "previous result")
until(lambda: not show()["host"])
first = Path(show()["session"])
assert first.parent == home / "hosts" and first.is_file()
first.unlink()
seeded = run("send", "pilot", "--wait", "carry on")
assert "could not be resumed" in seeded and "previous result" in seeded
assert seeded.index("</regent-record>") < seeded.index("carry on")
assert show()["superseded"] == [str(first)]
assert any(i["kind"] == "lost-session" for i in read("_inbox")["items"])
assert "could not be resumed" not in run("send", "pilot", "--wait", "after")
assert not any(i["kind"] == "lost-session" for i in read("_inbox")["items"])
until(lambda: not show()["host"])
second = Path(show()["session"])
assert second != first and second.parent == home / "hosts"
# A title is not another conversation. A prompt is.
with second.open("a") as writer:
    writer.write('{"type":"session_info","name":"user"}\n')
assert "titled" in run("send", "pilot", "--wait", "titled")
assert show()["session"] == str(second) and not show()["conflict"]
until(lambda: not show()["host"])
with second.open("a") as writer:
    writer.write('{"type":"message","id":"theirs","message":{"role":"user","content":"typed elsewhere"}}\n')
pending = run("send", "pilot", "--ask", "stay queued")
until(lambda: show()["conflict"])
assert not show()["host"] and read("show", pending)["held"]
assert any(i["kind"] == "session-held" for i in read("_inbox")["items"])
run("daemon", "restart")
assert show()["conflict"] and show()["session"] == str(second)
run("send", "pilot", "you may continue", "--note")
assert "stay queued" in run("wait", pending, "--timeout", "12")
assert show()["superseded"] == [str(first), str(second)] and not show()["conflict"]
