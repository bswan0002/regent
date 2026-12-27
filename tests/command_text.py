"""What the commands print for a person: whose, how old, where, and how a Request ended."""
import json
import os
import re
import subprocess
import time

import scratch

TIME = r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d"


root = scratch.home / "work"
root.mkdir()
log = scratch.home / "alerts"
(scratch.config / "config.toml").write_text(f'[hooks.post-attention]\nlog = ["/bin/sh", "-c", "cat >> {log}; echo >> {log}"]\n')


def run(*args, **opts):
    return scratch.run(*args, cwd=root, **opts)


def read(*args):
    return json.loads(run(*args, "--json"))


def settle(name, text, *flags):
    run("next", name)
    run("settle", name, *flags, data=text)


git = ["git", "-c", "user.name=t", "-c", "user.email=t@invalid"]
subprocess.run([*git, "init", "-qb", "main"], cwd=root, check=True)
subprocess.run([*git, "commit", "-qm", "first", "--allow-empty"], cwd=root, check=True)
run("project", "add", str(root))

# create: the first line is for scripts, and the rest for a person.
one = run("create", "-H", "none", "Add tests\nfor dates").splitlines()
assert one[0] == "general-1 m1" and one[1] == "  role general: none", one
assert one[2] == f"  workspace {os.path.realpath(root)} (shared)" and one[3] == "  its Reply goes to your inbox", one
own = run("create", "-H", "none", "--name", "side", "--isolation", "isolated", "--reply", "", "x")
assert "work.side (isolated, branch side)" in own and "goes to nobody. Read it with show m" in own, own
model = run("new", "native", "-H", "claude", "-m", "opus", "-e", "high", "--permission-mode", "manual", "--no-attach")
assert "claude, model opus, effort high, permission mode manual" in model and "Reply" not in model, model

# requests and inbox
row = run("requests", "m1")
assert re.search(r"m1 human → general-1 queued \d+s Add tests", row), row
settle("general-1", "Added 14.")
assert re.search(r"m1 human → general-1 done ran \d+s Add tests", run("requests", "m1"))
text = run("inbox")
assert re.fullmatch(rf"=== m1\.r from general-1 \(message\)  {TIME}\nReply to m1 from general-1 \(\"Add tests\"\):\nAdded 14\.", text), text
shown = time.mktime(time.strptime(re.search(TIME, text)[0], "%Y-%m-%d %H:%M:%S"))
assert abs(time.time() - shown) < 60, text       # the local time, not UTC
assert re.search(rf"\(resolved {TIME}\)", run("inbox", "--all"))
assert run("wait", "m1") == "Added 14."

# A batch is one Message, one attention item and one hook, however many Threads were in it.
batch = read("create", "-H", "none", "Fix the test", "Speed it up", "Give up")
names = [t["name"] for t in batch["targets"]]
settle(names[1], "Twice as fast.")
settle(names[0], "Fixed.")
assert run("inbox") == "Your inbox is empty."
run("next", names[2])
run("fail", "No access.", actor=batch["targets"][2]["id"])
items = [i for i in read("_inbox")["items"] if not i["resolved"]]
assert [i["action"] for i in items] == [batch["batch"] + ".r"], items
mail = read("_inbox")["messages"]
assert [m["id"] for m in mail] == [batch["batch"] + ".r"], mail
scratch.until(lambda: log.exists() and batch["batch"] in log.read_text())
told = [json.loads(line)["attention"] for line in log.read_text().splitlines() if line]
assert [a["kind"] for a in told] == ["message", "message"] and "2 others" in told[-1]["summary"], told
text = run("inbox")
ids = [t["request"] for t in batch["targets"]]
assert f"{batch['batch']} is complete: all 3 of its Requests have ended." in text, text
assert f'Reply to {ids[0]} from {names[0]} ("Fix the test"):\nFixed.' in text and "Twice as fast." in text, text
assert f'{ids[2]} to {names[2]} ("Give up") failed: No access.' in text, text
assert run("inbox") == "Your inbox is empty."
assert read("show", ids[1] + ".r")["body"] == "Twice as fast."
both = run("wait", batch["batch"])
assert f"Reply to {ids[0]} from {names[0]}" in both and "failed: No access." in both, both

# Waiting for a batch reads it, and --wake each keeps a Message for each Reply.
again = read("create", "-H", "none", "a", "b")
for t in again["targets"]:
    settle(t["name"], "ok")
run("wait", again["batch"])
assert run("inbox") == "Your inbox is empty."
each = read("create", "-H", "none", "--wake", "each", "a", "b")
settle(each["targets"][0]["name"], "early")
assert "early" in run("inbox")
settle(each["targets"][1]["name"], "late")
assert "late" in run("inbox") and "complete" not in run("inbox", "--all").split("late")[-1]

# send: the id alone on stdout, and why a Message has to wait beside it.
def aside(*args, actor=""):
    env = dict(os.environ, **({"REGENT_AGENT": actor} if actor else {}))
    done = subprocess.run([scratch.cli, "send", *args], cwd=root, env=env, capture_output=True, text=True, timeout=15)
    assert done.returncode == 0 and re.fullmatch(r"m\d+\n", done.stdout), done
    return done.stderr.strip()


run("new", "low", "-H", "none", "--wake-budget", "1")
assert aside("low", "one") == ""
run("next", "low")
assert aside("low", "two").endswith("goes to low when its running turn ends")
assert aside("low", "three", "--mode", "steer").endswith("goes into low's running turn")
assert re.search(rf"goes to low at {TIME}$", aside("low", "four", "--after", "1h"))
# An agent's shell can mix stderr into what it reads, so it gets the id alone.
assert aside("low", "five", actor=read("show", "side")["id"]) == ""

peek = run("peek", "general-1", "--once").splitlines()
assert re.fullmatch(r"Following general-1 \(thread-1\): idle\. Ctrl-C stops\.", peek[0]), peek[0]
assert all(re.match(TIME, line) for line in peek[1:] if " turn " in line or " in " in line), peek
print("ok command text")
