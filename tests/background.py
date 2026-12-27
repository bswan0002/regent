"""The agent's native reviewer holds its Reply, including through a restart."""
import time
from scratch import config, home, read, run, until

config.mkdir(exist_ok=True)
(config / "config.toml").write_text("headless_idle_timeout_seconds=1\n")
run("new", "pilot")
mid = run("send", "pilot", "--ask", "background reviewer")
until(lambda: read("show", mid)["state"] == "Waiting")
pilot = read("show", "pilot")
assert set(pilot["holding"]) == {"agent/review-1", "background"}
assert pilot["background"]
run("daemon", "restart")
time.sleep(1.2)
assert read("show", "pilot")["host"] == pilot["host"]
assert read("show", mid)["state"] == "Waiting"
assert not any(m["re"] == mid for m in read("_inbox")["messages"])
(home / "reviewed").touch()
assert run("wait", mid, "--timeout", "5") == "review complete"
until(lambda: not read("show", "pilot")["host"])
assert read("show", "pilot")["holding"] == []
