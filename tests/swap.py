"""The outgoing turn cannot answer a Request. A failed incoming launch rolls back."""
from scratch import home, read, run, until

run("new", "lead", "--model", "before", "--effort", "high")
run("new", "child", "--parent", "lead", "-H", "none")
assert "first" in run("send", "lead", "--wait", "first")
old = read("show", "lead")
run("set", "lead", "--brief", fail=True)
run("set", "lead", "--brief", "-H", "claude", fail=True)
(home / "wait-brief").touch()
run("set", "lead", "-H", "pi", "--brief", "-m", "other/model")
until(lambda: (home / "briefing").exists())
assert read("show", "lead")["target"]["harness"] == "pi"
run("set", "lead", "-H", "codex", fail=True)
request = run("send", "lead", "next job", "--ask", "--now")
run("daemon", "restart")
assert read("show", request)["state"] == "Queued"
(home / "wait-brief").unlink()
result = run("wait", request, "--timeout", "10")
assert "pi heard" in result and "Carry the handoff text." in result and "next job" in result, result[:400]
new = read("show", "lead")
assert new["name"] == "lead" and old["id"] == new["id"] and new["dir"] == old["dir"]
assert new["harness"] == "pi" and new["model"] == "other/model" and new["effort"] == ""
assert new["backup"] is None and new["target"] is None and old["session"] != new["session"]
assert read("show", "child")["parent"] == new["id"]
assert "handoff" not in run("send", "lead", "--wait", "third")
run("set", "lead", "-H", "claude", "-m", "kept")
assert "hello" in run("send", "lead", "--wait", "hello")
good = read("show", "lead")
(home / "pi-down").touch()
run("set", "lead", "-H", "pi")
run("daemon", "restart")
text = run("send", "lead", "--wait", "preserve this")
assert "heard:" in text and "preserve this" in text
restored = read("show", "lead")
assert restored["session"] == good["session"] and restored["model"] == "kept" and restored["harness"] == "claude"
alerts = read("_inbox", "--all")["items"]
assert any(item["kind"] == "swap-failed" and item["resolved"] for item in alerts)
(home / "fail-brief").touch()
run("set", "lead", "--brief", "-H", "pi")
assert "old driver" in run("send", "lead", "--wait", "old driver")
assert read("show", "lead")["session"] == good["session"]
