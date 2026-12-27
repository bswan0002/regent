"""SDK signals, profile scope, restart, scheduled and human recovery."""
from scratch import config, home, read, run, until

(config / "config.toml").write_text("usage_limit_fallback_seconds=90\n")
roles = config / "roles"
roles.mkdir()
(roles / "other.toml").write_text(f'[launch.env]\nCLAUDE_CONFIG_DIR="{home}/other"\n')
for name in ["first", "second", "third", "billing"]:
    run("new", name)
run("new", "independent", "--role", "other")
run("new", "manual", "-H", "none")
# Long enough that a slow machine gets through the restart before the limit ends.
first = run("send", "first", "--ask", "account fixture reported for 10s")
p = until(lambda: read("show", "first")["paused"])
assert p["basis"] == "reported" and "Usage limit" in run("inbox")
assert p == read("show", "second")["paused"]
assert read("show", "independent")["paused"] is None
assert "heard" in run("send", "independent", "hello", "--wait")
second = run("send", "second", "sibling", "--ask", actor="manual")
assert not (home / "turns-second").exists()
run("daemon", "restart")
assert read("show", "first")["paused"] == p
assert "Continue where you left off." in run("wait", first, "--timeout", "15", timeout=20)
assert "sibling" in run("wait", second, "--timeout", "8")
assert "Usage limit" not in run("inbox")
assert len((home / "turns-first").read_text().splitlines()) == 2
third = run("send", "third", "--ask", "account fixture")
fallback = until(lambda: read("show", "third")["paused"])
assert fallback["basis"] == "fallback" and fallback["fallback"] == 90000, fallback
assert "probe" in run("send", "first", "--wait", "probe")
assert "Continue where you left off." in run("wait", third, "--timeout", "6")
assert "billing_error" in run("send", "billing", "--wait", "account fixture billing", fail=True)
assert read("show", "billing")["paused"] is None

blocked, = [item for item in read("_inbox")["items"] if item["kind"] == "account-blocked"]
assert "billing_error" in blocked["summary"]
run("seen", blocked["id"])
run("daemon", "restart")
assert next(i for i in read("_inbox")["items"] if i["id"] == blocked["id"])["seen"]
run("send", "independent", "--wait", "other")
assert any(i["kind"] == "account-blocked" for i in read("_inbox")["items"])
run("send", "first", "--wait", "probe")
assert not any(i["kind"] == "account-blocked" for i in read("_inbox")["items"])
assert next(i for i in read("_inbox", "--all")["items"] if i["id"] == blocked["id"])["resolved"]
