"""What the Fleet says about a Thread at each width: side pane or strip, whole
pull request URL, branch, waits, folded attention, states and hover."""
import json
import os
from scratch import home, read, repo, run, until
from terminal import Tui

tools = home / "tools"
tools.mkdir()
(tools / "gh").write_text("#!/bin/sh\nexit 1\n")
(tools / "gh").chmod(0o700)
os.environ["PATH"] = f"{tools}:" + os.environ["PATH"]
root = repo(home / "work")
run("project", "add", str(root), "--name", "desk")
lead = read("new", "lead", "-H", "none", cwd=root)["id"]
kid = read("new", "kid", "--parent", lead, "-H", "none")["id"]
grandkid = read("new", "grandkid", "--parent", kid)["id"]
branched = read("new", "branched", "-H", "none", "--isolation", "isolated", "--branch", "topic/deep-branch-name", cwd=root)["id"]
until(lambda: read("show", branched)["checkout"]["state"] == "ready")
url = "https://github.com/a-long-organization-name/a-long-repository-name/pull/1234567"
run("pr", "link", branched, url)
job = run("run", "--timeout", "90m", "--", "sh", "-c", "sleep 60 # " + "padding " * 20, actor=lead)


def pane(t):
    """The text right of the divider."""
    return [line[line.index("│") + 1:].strip() for line in t.lines if "│" in line]


def row(t, name):
    return next((line for line in (each.split("│")[0] for each in t.lines[1:-1]) if f" {name}" in line), "")


def y(t, name):
    return next(i for i, line in enumerate(t.lines) if i and f" {name}" in line.split("│")[0])


with Tui(cols=140, rows=30, cwd=root) as t:
    t.expect("branched")
    t.check(lambda s: any(line.startswith("lead") for line in pane(s)))
    t.expect("1 wait ")
    assert any(" of 90m" in line for line in pane(t)), t.text
    t.send("G")
    t.check(lambda s: any(line.startswith("branched") for line in pane(s)))
    assert any("⎇ topic/deep-branch-name" in line for line in pane(t)), t.text
    joined = "".join(pane(t))
    assert url in joined, joined
    # Each piece of a broken URL links to the whole of it.
    assert t.raw.count(url.encode()) >= 2
    # A narrower screen keeps the details in a strip under the list.
    t.resize(104, 32)
    t.check(lambda s: "│" not in s.text and "topic/deep-branch-name" in s.text and url in s.text)
    t.resize(140, 30)
    t.check(lambda s: pane(s))
    # The pane is not part of the list, so a click there selects nothing.
    t.send("g")
    t.check(lambda s: any(line.startswith("lead") for line in pane(s)) or "▌" in s.lines[2])
    t.click(130, y(t, "branched"))
    t.pump(.4)
    assert "branched" not in pane(t)[0], t.text

    # A fold counts what it hides, on the row that hides it.
    message = run("send", grandkid, "need approval\ncall: " + json.dumps({"command": "true"}), "--ask")
    t.check(lambda s: "grandkid !1" in s.text and "1 approval" in s.lines[0])
    assert "!" not in row(t, "lead")
    # The Fleet names the call and the way to review it, and never decides it.
    t.click(0, y(t, "grandkid"))
    t.send("\x1b")
    t.check(lambda s: any(line.startswith("grandkid") for line in pane(s)))
    t.check(lambda s: '! Bash: {"command":"true"}' in pane(s) and any(line.startswith("approve approval-") for line in pane(s)))
    t.resize(104, 24)
    t.expect('! Bash: {"command":"true"}')
    t.expect("C review in Chat")
    t.send("yY")
    t.pump(.5)
    assert read("show", grandkid)["approvals"], t.text
    t.resize(140, 30)
    t.check(pane)
    run("send", "human", "from kid", "--ask", actor=kid)
    t.check(lambda s: "kid !1" in row(s, "kid"))
    t.click(0, y(t, "lead"))
    t.check(lambda s: "grandkid" not in s.text and "!2" in row(s, "lead"))
    t.expect("2 in folded Threads")
    t.click(0, y(t, "lead"))
    t.check(lambda s: "grandkid" in s.text and "!" not in row(s, "lead"))
    run("approve", read("show", grandkid)["approvals"][0]["id"])
    t.check(lambda s: "approval" not in s.lines[0])

    # A stopped Thread was cut off, which looks unlike an idle one.
    assert "○ branched" in t.text
    run("send", grandkid, "sh: sleep 30")
    t.expect("● grandkid")
    run("stop", grandkid)
    t.expect("◌ grandkid")

    # Hover tints only what a click acts on, and a key ends it.
    tint = b"48;2;35;39;46"
    at = len(t.raw)
    assert tint not in t.raw
    t.mouse(10, y(t, "branched"), 35)
    t.check(lambda s: tint in s.raw[at:])
    before = [line.split("│")[0] for line in t.lines if line.startswith("▌")]
    at = len(t.raw)
    t.mouse(130, y(t, "branched"), 35)
    t.pump(.4)
    t.pump(.4)
    assert tint not in t.raw[at:], t.raw[at:]
    assert before == [line.split("│")[0] for line in t.lines if line.startswith("▌")]
run("cancel", job, actor=lead)
