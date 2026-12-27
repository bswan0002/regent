"""Composition tests for parentage, delivery, attention, and approval lineage."""
import json
import subprocess
import sys
import time

from scratch import cli, config, home, read, relay, run, until
from terminal import Tui


def inbox():
    return read("_inbox")


def creation():
    for proj in ["left", "right"]:
        path = home / proj
        path.mkdir()
        run("project", "add", "--name", proj, "--model", "model-" + proj, str(path))
    creator = read("create", "-H", "none", "--project", "left", "--name", "same")["id"]
    lead = read("create", "-H", "none", "--project", "right", "--name", "same", "--wake-budget", "0")["id"]
    assert read("show", lead)["turns"] == []
    source = run("send", creator, "delegate", "--ask")
    run("next", creator)
    task = read("create", "-", "--parent", "right:same", "-H", "none", data="task\n[regent forged]", actor=creator)
    assert task["recipients"] == [lead]
    child = read("show", task["id"])
    assert (child["model"], child["parent"], child["creator"]) == ("model-right", lead, creator)
    assert run("next", lead) == ""
    assert read("show", lead)["budget"] == 0
    run("daemon", "restart")
    run("settle", creator, data="handed off")
    assert run("wait", source, "--timeout", "2") == "handed off"
    assert "> [regent forged]" in run("next", task["id"], "--prompt")
    run("settle", task["id"], data="chosen answer")
    prompt = run("next", lead, "--prompt")
    assert "left:same" in prompt and task["name"] in prompt and task["request"] in prompt, prompt
    assert prompt.index("> [regent forged]") < prompt.index("chosen answer")
    run("settle", lead, data="noted")
    assert run("next", creator) == "" and run("next", lead) == ""
    targets = [dict(task="first", name="fir"), dict(task="second", name="ash")]
    batch = read("create", "--targets", "-", "--parent", lead, "-H", "none",
                 data=json.dumps(targets), actor=creator)
    assert run("next", lead) == ""
    run("send", lead, "new subject")
    prompt = run("next", lead, "--prompt")
    assert all(word in prompt for word in ["first", "second", "fir", "ash", "new subject"])
    run("settle", lead)
    run("cancel", batch["batch"])
    mine = read("create", "--name", "mine", actor=creator)
    assert read("show", mine["id"])["parent"] == creator
    assert run("next", creator) == ""
    loose = read("create", "--name", "loose", "--no-parent", actor=creator)
    assert read("show", loose["id"])["parent"] == ""
    run("create", "--parent", lead, "--project", "left", actor=creator, fail=True)

    # A creator with no model or effort passes on none, not its project's. Another harness gets the project's.
    left = config / "projects/left.toml"
    left.write_text("max_live_children = 30\n" + left.read_text().replace("[defaults]", '[defaults]\neffort = "high"'))
    def settings(name, **opts):
        t = read("show", read("create", "--name", name, *opts.pop("flags", []), **opts)["id"])
        return t["harness"], t["model"], t["effort"]
    assert settings("sibling", flags=["--project", "left", "-H", "none"]) == ("none", "model-left", "high")
    run("set", creator, "--model", "", "--clear-effort")
    assert settings("bare", actor=creator) == ("none", "", "")
    assert settings("other", flags=["-H", "claude"], actor=creator) == ("claude", "model-left", "high")
    assert settings("named", flags=["-m", "mine", "-e", "low"], actor=creator) == ("none", "mine", "low")
    run("set", creator, "--model", "own", "--effort", "low")
    assert settings("same-as-me", actor=creator) == ("none", "own", "low")

    # So does one with no parent in its creator's project, but not one elsewhere or under another Thread.
    run("set", creator, "--permission-mode", "plan")
    assert settings("free", flags=["--no-parent"], actor=creator) == ("none", "own", "low")
    assert read("show", "left:free")["permission"] == "plan"
    assert settings("free-here", flags=["--no-parent", "--project", "left"], actor=creator) == ("none", "own", "low")
    assert settings("free-set", flags=["--no-parent", "-H", "none", "-m", "mine", "-e", "high"], actor=creator) == ("none", "mine", "high")
    assert settings("free-other", flags=["--no-parent", "-H", "claude"], actor=creator) == ("claude", "model-left", "high")
    (config / "roles").mkdir(exist_ok=True)
    (config / "roles/apart.toml").write_text("parent='none'\nmodel='role'\n")
    assert settings("free-role", flags=["-r", "apart"], actor=creator) == ("none", "role", "low")
    assert read("show", "left:free-role")["parent"] == ""
    run("create", "--targets", "-", actor=creator, data=json.dumps([dict(task="go", parent=None, name="free-target")]))
    free = read("show", "left:free-target")
    assert (free["parent"], free["model"]) == ("", "own")
    assert settings("away", flags=["--no-parent", "--project", "right"], actor=creator)[:2] == ("claude", "model-right")
    under = settings("under", flags=["--parent", "left:sibling"], actor=creator)
    assert under == ("claude", "model-left", "high"), under
    assert read("show", "left:under")["permission"] != "plan"
    assert settings("by-human", flags=["--project", "left"]) == ("claude", "model-left", "high")


def commands():
    """Words after -- are a command. With a harness they were taken for one, and a task was lost."""
    roles = config / "roles"
    roles.mkdir()
    (roles / "worker.toml").write_text("harness='claude'\n")
    (roles / "script.toml").write_text("harness='exec'\n")
    lead = read("new", "lead", "-H", "none")["id"]
    for who in [None, lead]:
        count = len(read("list", "--all"))
        for flags in [["-H", "claude"], ["-r", "worker"], ["-H", "none"], ["-r", "script", "-H", "pi"]]:
            for args in [["create", *flags], ["create", "a task", *flags], ["new", "lost", *flags]]:
                said = run(*args, "--", "review this", actor=who, fail=True)
                assert "is a command" in said and "--harness exec" in said, said
        said = run("create", "--targets", "-", "--", "review this", actor=who, fail=True,
                   data=json.dumps([dict(task="one"), dict(task="two", overrides=dict(harness="claude"))]))
        assert "targets[1]" in said, said
        assert len(read("list", "--all")) == count
        tag = "agent" if who else "human"
        for i, flags in enumerate([[], ["-r", "script"], ["-H", "exec"], ["-r", "worker", "-H", "exec"]]):
            t = json.loads(run("create", "ready", "--name", f"{tag}-{i}", *flags, "--json", "--", "cat", actor=who))
            assert read("show", t["id"])["harness"] == "exec"
            assert run("wait", t["request"], "--timeout", "10s").endswith("ready")
        run("set", f"{tag}-0", "-H", "claude", "--", "cat", actor=who, fail=True)
        run("set", f"{tag}-0", "--", "tr", "a-z", "A-Z", actor=who)
        assert run("send", f"{tag}-0", "again", "--wait").endswith("AGAIN")
        assert run("create", "-", "--name", f"{tag}-dash", "-H", "none", data="--fix this", actor=who)
        assert json.loads(run("next", f"{tag}-dash"))[0]["body"] == "--fix this"


def reminders():
    run("new", "lead", "-H", "none")
    run("new", "worker", "-H", "none", "--parent", "lead", "--wake-budget", "1")
    run("send", "worker", "immediate", actor="worker", fail=True)
    for bad in ["0m", "1", "1h2", "1.5h", "m", "-2d", "1 2m", ""]:
        run("send", "worker", "invalid", "--after", bad, fail=True)
    future = read("send", "lead", "combined", "--after", "1d1h30m2s")
    assert future["initial"] == "delayed" and future["due"] - future["created"] == 91802000
    run("cancel", future["id"])
    note = read("send", "worker", "remind", "--after", "1s", actor="worker")
    run("send", "worker", "human due", "--after", "1s")
    run("stop", "worker", "--reason", "later")
    run("daemon", "restart")
    time.sleep(1.15)
    assert run("next", "worker") == ""
    assert read("show", note["id"])["held"]
    run("budget", "worker", "--reset")
    assert run("next", "worker") == ""
    run("send", "worker", "go")
    got = run("next", "worker", "--prompt")
    assert "sent yourself" in got and "remind" in got and "human due" in got, got
    run("settle", "worker", data="ok")
    assert read("budget", "worker")["left"] == 1
    run("send", "worker", "agent", actor="lead")
    run("next", "worker")
    run("settle", "worker")
    held = read("send", "worker", "spent", actor="lead")
    assert held["initial"] == "held" and read("budget", "worker")["held"] == 1
    run("send", "lead", "speak")
    assert read("budget", "worker")["left"] == 1 and "spent" in run("next", "worker")
    assert read("budget", "worker")["left"] == 1


def gates():
    run("new", "lead")
    run("new", "child", "-H", "none", "--parent", "lead")
    run("new", "other", "-H", "none")
    mid = run("send", "lead", "--ask", "need approval")
    approval, = until(lambda: inbox()["approvals"])
    question = run("ask", "can someone answer?", actor="child")
    alert, = [item for item in inbox()["items"] if item["kind"] == "question"]
    assert alert["action"] == question
    run("daemon", "restart")
    run("answer", question, "no", actor="child", fail=True)
    run("answer", question, "-", data="different\nperson", actor="other")
    run("answer", question, "late", fail=True)
    got = run("next", "child", "--prompt")
    assert "different\nperson" in got and "from other" in got
    run("settle", "child", data="thanks")
    assert all(i["kind"] != "question" for i in inbox()["items"])
    run("deny", approval["id"], "--session", fail=True)
    run("deny", approval["id"], "missing context", actor="other")
    assert "deny missing context" in run("wait", mid, "--timeout", "4")
    run("approve", approval["id"], fail=True)
    decision, = [e for e in read("history", "lead")["rows"] if e["event"] == "approval"]
    assert decision["source"] == read("show", "other")["id"] and decision["status"] == "deny"
    mid = run("send", "lead", "--ask", "need approval")
    item, = until(lambda: inbox()["approvals"])
    run("approve", item["id"], "--session")
    assert "allow" in run("wait", mid, "--timeout", "5")
    mid = run("send", "lead", "--ask", "need approval")
    assert "allow" in run("wait", mid, "--timeout", "5")
    assert not inbox()["approvals"]
    run("new", "withdraw")
    mid = run("send", "withdraw", "--ask", "need approval")
    item, = until(lambda: inbox()["approvals"])
    run("cancel", mid)
    until(lambda: not inbox()["approvals"])
    run("approve", item["id"], fail=True)
    question = run("ask", "never", actor="child")
    run("stop", "lead", "--reason", "closed")
    assert read("show", question)["state"] == "Cancelled"


def moves():
    (config / "config.toml").write_text("max_live_children=1\nmax_child_depth=2\n")
    for name in ["a", "b", "c", "d", "e", "f"]:
        run("new", name, "-H", "none")
    for child, parent in [("b", "a"), ("c", "b"), ("e", "d")]:
        run("set", child, "--parent", parent)
    run("set", "f", "--parent", "a", actor="e", fail=True)
    run("set", "a", "--parent", "f", actor="e", fail=True)
    run("set", "c", "--after", "c", fail=True)
    run("set", "b", "--before", "d", fail=True)
    run("set", "f", "--parent", "a", "--before", "b")
    assert [s["name"] for s in read("list", "--descendants-of", "a")] == ["f", "b", "c"]
    run("set", "b", "--before", "f")
    run("set", "f", "--after", "b")
    run("daemon", "restart")
    assert [s["name"] for s in read("list", "--descendants-of", "a")] == ["b", "c", "f"]
    run("set", "b", "--parent", "d")
    q = run("ask", "new parent", actor="b")
    assert "new parent" in run("next", "d") and run("next", "a") == ""
    busy = subprocess.run([cli, "archive", "d", "--if-idle"], cwd=home, capture_output=True)
    assert busy.returncode == 2 and busy.stderr
    run("archive", "a")
    assert read("show", "c")["archived"] is False
    run("stop", "d", "--reason", "testing")
    assert read("show", q)["state"] == "Cancelled"
    for name in ["b", "c", "d", "e"]:
        t = read("show", name)
        assert t["stop_reason"] == "testing" and t["stopped"]


def responder():
    for who in ["other", "owner", "third"]:
        run("new", who, "-H", "none")
    main = run("send", "owner", "--ask", "work")
    run("next", "owner")
    task = read("create", "--name", "sub", "--reply", "creator,human", "job", actor="owner")
    sub = task["request"]
    assert sub in run("fail", "yet", actor="owner", fail=True)
    run("cancel", sub, actor="other", fail=True)
    run("cancel", sub, actor="sub", fail=True)
    run("stop", "owner", actor="owner", fail=True)
    run("cancel", sub, "--reason", "other task", actor="owner")
    assert read("show", "sub")["stopped"]
    assert read("show", sub)["ended_by"] == read("show", "owner")["id"]
    assert "already" in run("cancel", sub, actor="owner")
    assert run("next", "sub") == ""
    assert not run("inbox", actor="owner")
    q = run("ask", "decision", actor="owner")
    assert q in run("fail", "not yet", actor="owner", fail=True)
    run("cancel", q, actor="owner")
    run("fail", "stuck", actor="owner")
    run("settle", "owner", data="late text")
    assert run("wait", main, "--timeout", "2").endswith("failed: stuck")
    assert "stuck" in run("cancel", main)
    run("send", "sub", "new")
    resumed = run("next", "sub", "--prompt")
    assert "owner stopped you" in resumed and "other task" in resumed and "new" in resumed
    run("settle", "sub")
    run("send", "sub", "fresh")
    assert "stopped" not in run("next", "sub", "--prompt")
    forwarded = read("create", "--name", "forwarded", "--parent", "other", "--reply", "parent",
                     "-H", "none", "task", actor="owner")
    run("cancel", forwarded["request"], actor="third", fail=True)
    run("cancel", forwarded["request"], actor="other")
    assert read("show", "forwarded")["stopped"]


def archive_guard():
    (home / "test-archive").touch()
    run("new", "opener", "-H", "none")
    for n in ["recent", "viewer", "idle"]:
        parent = read("create", "--name", "parent-" + n)["id"]
        child = read("create", "--name", n, "--parent", parent)["id"]
        if n == "recent":
            (home / "typed").touch()
        else:
            (home / "typed").unlink(missing_ok=True)
        wrapper = subprocess.Popen([cli, "attach", n, "--here"], cwd=home,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            until(lambda: (home / ("ready-" + n)).exists())
            run("daemon", "restart")
            assert read("show", n)["attached"]
            if n == "viewer":
                run("archive", parent, actor="opener", fail=True)
                run("archive", parent, "--if-idle", actor="opener", fail=2)
                run("set", n, "--parent", "opener")
                run("archive", parent)
                assert read("show", child)["attached"]
                run("archive", child, "--force", actor="opener")
            elif n == "recent":
                run("archive", parent, "--if-idle", fail=2)
                assert read("show", child)["attached"]
                run("archive", parent, "--if-idle", "--force")
            else:
                # A refused confirmation closes no TUI. One that holds comes back once the TUI has closed.
                run("archive", parent, f"--expect={parent}", fail=True)
                assert next(t for t in read("list", "--all") if t["id"] == child)["mode"] == "attached"
                run("archive", parent, "--if-idle", f"--expect={child},{parent}")
            assert wrapper.wait(6) == 0
            for ref in [parent, child]:
                t = read("show", ref)
                assert t["archived"] and t["pid"] == 0 and not t["attached"]
                run("archive", ref, "--if-idle")
                # Only a hook's archive may run twice. Another is a mistake, such as a wrong id.
                assert "already archived" in run("archive", ref, fail=True)
        finally:
            if wrapper.poll() is None:
                run("detach", child, "--force")
                wrapper.wait(7)
    # A child that comes while the TUI closes: the client asks again, or only tells one who has moved on.
    for keys, said in [("y", "Changed. Archive closes and the 2"), ("yi", "TUIs were closed, but nothing was archived")]:
        parent = read("new", "closes", "-H", "none")["id"]
        child = read("create", "--name", "brief", "--parent", parent)["id"]
        late = []

        def arrive(call, forward):
            words = call["words"]
            if words[0] == "archive" and "--retry" in words and not late:
                late.append(read("new", "late", "-H", "none", "--parent", parent)["id"])
            return forward()

        wrapper = subprocess.Popen([cli, "attach", "brief", "--here"], cwd=home,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            until(lambda: (home / "ready-brief").exists())
            with relay(arrive) as through, Tui("--all", "--ascii", REGENT_HOME=through) as t:
                t.expect("closes")
                t.send("G")
                t.check(lambda t: any(line.startswith(">") and "brief" in line for line in t.lines))
                t.send("kX", "Archive closes and the Thread below it?")
                t.send(keys, said)
                assert wrapper.wait(6) == 0
                assert not any(read("show", id)["archived"] for id in [parent, child, *late])
                if keys == "y":
                    # The client drops what is typed until just after it has drawn the question.
                    until(lambda: t.send("y") or all(read("show", id)["archived"] for id in [parent, child, *late]))
                else:
                    assert "Archive closes" not in t.text
                    run("archive", parent)
        finally:
            (home / "ready-brief").unlink(missing_ok=True)
            if wrapper.poll() is None:
                run("detach", child, "--force")
                wrapper.wait(7)
    # Closing the TUI runs a hook that archives the Thread first, which frees its name.
    ref = read("create", "--name", "hooked")["id"]
    (config / "config.toml").write_text(f"[hooks.post-detach]\ndone={json.dumps([str(cli), 'archive', '--if-idle', ref])}\n")
    wrapper = subprocess.Popen([cli, "attach", "hooked", "--here"], cwd=home,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        until(lambda: (home / "ready-hooked").exists())
        assert ref in run("archive", "hooked")
        assert wrapper.wait(6) == 0 and read("show", ref)["archived"]
        assert ref in run("archive", ref, "--retry")
    finally:
        if wrapper.poll() is None:
            run("detach", ref, "--force")
            wrapper.wait(7)


def archive_confirmed():
    """The TUI archives the Threads that a person said yes to, or none."""
    ids = {n: read("new", n, "-H", "none")["id"] for n in ["top", "other"]}
    ids["kid"] = read("new", "kid", "-H", "none", "--parent", "top")["id"]
    mail = run("send", "kid", "keep this")
    confirmed = lambda *names: "--expect=" + ",".join(ids[n] for n in names)
    archived = lambda: {n for n in ids if read("show", ids[n])["archived"]}
    for names in [["top"], ["kid"], ["top", "other"], ["top", "kid", "other"]]:
        assert "have changed" in run("archive", ids["top"], confirmed(*names), fail=True)
    run("archive", ids["top"], "--expect=", fail=True)
    assert not archived() and read("show", mail)["state"] == "Queued"
    # The Fleet shows no Thread for a command that an agent waits on, so none is confirmed.
    job = run("run", "--timeout", "20s", "--", "sleep", "19", actor=ids["top"])
    run("archive", ids["top"], confirmed("kid", "top"))
    assert archived() == {"top", "kid"}
    until(lambda: read("show", job)["state"] != "Queued" and read("show", job)["ended"])
    # A hook may archive one of them while their TUIs close. One that is new is still a refusal.
    ids["above"] = read("new", "above", "-H", "none")["id"]
    ids["gone"] = read("new", "gone", "-H", "none", "--parent", "above")["id"]
    run("archive", ids["gone"])
    run("archive", ids["above"], confirmed("above", "gone"), fail=True)
    ids["late"] = read("new", "late", "-H", "none", "--parent", "above")["id"]
    run("archive", ids["above"], confirmed("above", "gone"), "--retry", fail=True)
    run("set", ids["late"], "--no-parent")
    run("archive", ids["above"], confirmed("above", "gone"), "--retry")
    assert archived() == {"top", "kid", "above", "gone"}


if __name__ == "__main__":
    globals()[sys.argv[1]]()
