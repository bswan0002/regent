"""Limits follow the config file, and a Thread with no parent counts against its creator."""
import json
import sys
import time

from scratch import config, home, read, run, until

settings = config / "config.toml"


def project(name, text=""):
    root = home / name
    root.mkdir()
    run("project", "add", "--name", name, str(root))
    path = config / f"projects/{name}.toml"
    base = path.read_text()

    def write(extra):
        path.write_text(base + extra)
    write(text)
    return root, write


def thread(name, scope, *args):
    return read("create", "-H", "none", "--project", scope, "--name", name, *args)["id"]


def names():
    return sorted(t["name"] for t in read("list", "--all"))


def limit_creator():
    alpha, write = project("alpha", "max_live_children=1\n[roles.top]\nparent='none'\n")
    project("beta", "max_live_children=5\n")
    lead = thread("lead", "alpha")
    peer = thread("peer", "alpha")

    def make(name, *args, actor=lead, **opts):
        return run("create", "-H", "none", "--name", name, *args, actor=actor, **opts)

    # A parentless Thread is its creator's child to the limit, whatever left it without one.
    make("loose", "--no-parent")
    assert read("show", "loose", actor=lead)["parent"] == ""
    refused = make("second", "--no-parent", fail=True)
    assert "max_live_children (1) refuses this create" in refused and "loose" in refused, refused
    make("second", "--role", "top", fail=True)
    make("second", fail=True)
    # The creator's own project sets the limit, not the one it names.
    make("second", "--no-parent", "--project", "beta", fail=True)
    # Another parent has its own room, and the user has no limit.
    make("under", "--parent", peer)
    make("crowd", "--parent", peer, fail=True)
    for name in ["mine", "yours"]:
        thread(name, "alpha", "--parent", "alpha:lead")
    make("second", "--no-parent", fail=True)

    # An edit reaches Threads that already exist, with no restart. Archiving makes room.
    write("max_live_children=4\n")
    make("second", "--no-parent")
    make("third", "--no-parent", fail=True)
    run("archive", read("show", "second", actor=lead)["id"])
    make("third", "--no-parent")
    write("")
    settings.write_text("max_live_children=4\n")
    make("fourth", "--no-parent", fail=True)
    settings.write_text("max_live_children=5\n")
    make("fourth", "--no-parent")

    # Every target counts, and a refusal makes none of them.
    settings.write_text("max_live_children=6\n")
    before = names()
    targets = json.dumps([dict(task="one", name="fifth", parent=None), dict(task="two", name="sixth")])
    run("create", "-H", "none", "--targets", "-", actor=lead, data=targets, fail=True)
    assert names() == before
    settings.write_text("max_live_children=7\n")
    run("create", "-H", "none", "--targets", "-", actor=lead, data=targets)

    # Moving to no parent is never refused, and gives back no room to the creator.
    settings.write_text("max_live_children=1\n")
    child = read("show", "under", actor=lead)["id"]
    run("set", child, "--no-parent", actor=lead)
    make("another", "--no-parent", fail=True)
    run("set", read("show", "fourth", actor=lead)["id"], "--parent", peer, actor=peer)
    refused = run("set", child, "--parent", peer, actor=lead, fail=True)
    assert "max_live_children (1) refuses this move" in refused, refused
    settings.write_text("max_live_children=2\n")
    run("set", child, "--parent", peer, actor=lead)
    # Unarchiving in place is not a move.
    settings.write_text("max_live_children=1\n")
    run("archive", child)
    run("unarchive", child, actor=lead)


def limit_depth():
    _, write = project("alpha", "max_child_depth=1\n")
    top = thread("top", "alpha")
    low = read("create", "-H", "none", "--name", "low", actor=top)["id"]
    for args in [[], ["--no-parent"]]:
        refused = run("create", "-H", "none", *args, actor=low, fail=True)
        assert "max_child_depth (1) refuses this create" in refused, refused
    write("max_child_depth=2\n")
    deep = read("create", "-H", "none", "--name", "deep", actor=low)["id"]
    run("create", "-H", "none", actor=deep, fail=True)
    # The deepest Thread that moves decides.
    other = thread("other", "alpha")
    refused = run("set", low, "--parent", other, actor=top)
    write("max_child_depth=1\n")
    run("set", low, "--parent", top, actor=top, fail=True)
    run("set", low, "--parent", top)


def limit_values():
    """Zero is refused where main refuses it, and still means "at once" for the idle timeout."""
    _, write = project("alpha")
    lead = thread("lead", "alpha")
    keys = ["wake_budget", "max_child_depth", "max_live_children", "question_attention_after_seconds",
            "request_attention_after_seconds", "turn_silent_after_seconds", "turn_silent_tool_after_seconds",
            "usage_limit_fallback_seconds"]
    for key in keys:
        for value in ["0", "-1", "1.5"]:
            settings.write_text(f"{key}={value}\n")
            assert f"{key}: expected a positive integer" in run("list", fail=True), (key, value)
        settings.write_text(f"{key}=1\n")
        run("list")
    settings.write_text("headless_idle_timeout_seconds=0\n")
    run("list")
    for key in ["max_child_depth", "max_live_children"]:
        write(f"{key}=0\n")
        refused = run("create", "-H", "none", "--no-parent", actor=lead, fail=True)
        assert f"{key}: expected a positive integer" in refused, refused
    write("")
    run("create", "-H", "none", "--no-parent", actor=lead)


def limit_projects():
    """An agent's Thread is its child, so another project needs a parent there, or none."""
    project("alpha")
    project("beta", "[roles.top]\nparent='none'\n")
    lead = thread("lead", "alpha")
    boss = thread("boss", "beta")
    before = names()
    for args in [["--project", "beta"], ["--project", "beta", "--role", "general"]]:
        refused = run("create", "-H", "none", "--name", "lost", *args, actor=lead, fail=True)
        assert "--no-parent" in refused and "alpha" in refused and "beta" in refused, refused
    assert names() == before

    def made(name, *args, actor=lead):
        out = read("create", "-H", "none", "--name", name, *args, actor=actor)
        t = read("show", out["id"])
        return t["project"], t["parent"]
    assert made("own", "--project", "alpha") == ("alpha", lead)
    assert made("loose", "--project", "beta", "--no-parent") == ("beta", "")
    assert made("role", "--project", "beta", "--role", "top") == ("beta", "")
    assert made("under", "--project", "beta", "--parent", boss) == ("beta", boss)
    # A command wait is no child, so it may run there.
    out = json.loads(run("run", "--project", "beta", "--json", "--", "true", actor=lead))
    assert read("show", out["id"])["parent"] == ""
    # The user has no Thread to be the parent.
    assert made("mine", "--project", "beta", actor=None) == ("beta", "")


def limit_targets():
    """One bad target refuses the call, before any Thread, Request or workspace exists."""
    project("alpha")
    lead = thread("lead", "alpha")
    thread("taken", "alpha")
    make = f'echo run >> "{home}/ran"; pwd'
    before = names()
    good = dict(task="fine", name="good")
    cases = [
        (dict(task="x", role="missing"), "targets[1]", "missing"),
        (dict(task="x", name="taken"), 'targets[1] ("taken")', "exists"),
        (dict(task="x", name="good"), 'targets[1] ("good")', "exists"),
        (dict(task="x", name="odd", parent="nobody"), 'targets[1] ("odd")', "nobody"),
        (dict(task="x", overrides=dict(harness="cobol")), "targets[1]", "cobol"),
        (dict(task="x", reply=["nobody"]), "targets[1]", "nobody"),
        (dict(name="empty"), "", "task"),
        (dict(task="x", tsk="typo"), "", "tsk"),
    ]
    for actor, extra in [(lead, []), (None, ["--project", "alpha", "--workspace", make])]:
        for bad, label, why in cases:
            for targets in [[good, bad], [good, bad, dict(task="last")]]:
                refused = run("create", "-H", "none", *extra, "--targets", "-", actor=actor,
                              data=json.dumps(targets), fail=True)
                assert label in refused and why in refused, (bad, refused)
    assert names() == before and read("requests", "--all") == []
    assert not (home / "ran").exists()
    # A default name steps aside for one that a later target gives.
    out = read("create", "-H", "none", "--targets", "-", actor=lead,
               data=json.dumps([dict(task="a"), dict(task="b", name="general-1")]))
    assert [t["name"] for t in out["targets"]] == ["general-2", "general-1"], out
    out = read("create", "-H", "none", "--project", "alpha", "--workspace", make, "--targets", "-",
               data=json.dumps([good, dict(task="b")]))
    assert (home / "ran").read_text() == "run\nrun\n", out


def limit_wakes():
    settings.write_text("wake_budget=2\n")
    run("new", "from", "-H", "none")
    run("new", "to", "-H", "none")
    run("new", "pinned", "-H", "none", "--wake-budget", "4")

    def budget(name="to"):
        b = read("budget", name)
        return b["left"], b["limit"], b["held"]

    def wake(text):
        run("send", "to", text, actor="from")
        assert text in run("next", "to")
        run("settle", "to")

    wake("one")
    assert budget() == (1, 2, 0) and budget("pinned") == (4, 4, 0)
    settings.write_text("wake_budget=5\n")
    assert budget() == (4, 5, 0) and budget("pinned") == (4, 4, 0)
    assert read("show", "to")["budget"] == 4
    assert {t["name"]: t["budget"] for t in read("list")} == {"from": 5, "to": 4, "pinned": 4}
    wake("two")
    # What was spent stays spent through a lower limit and a restart.
    settings.write_text("wake_budget=1\n")
    assert budget() == (0, 1, 0)
    run("daemon", "restart")
    assert budget() == (0, 1, 0)
    run("send", "to", "first", actor="from")
    # More room must not let a later Message pass one already held.
    settings.write_text("wake_budget=5\n")
    run("send", "to", "later", actor="from")
    run("send", "to", "delayed", "--after", "1s", actor="from")
    until(lambda: budget()[2] == 3)
    assert budget() == (3, 5, 3) and run("next", "to") == ""
    until(lambda: [a for a in read("_inbox")["items"] if a["kind"] == "budget"])
    run("budget", "to", "--reset")
    assert budget() == (5, 5, 0)
    prompt = run("next", "to", "--prompt")
    assert "first" in prompt, prompt


def limit_idle():
    settings.write_text("headless_idle_timeout_seconds=3600\n")
    run("new", "bot")
    run("send", "bot", "hello", "--wait")
    host = read("show", "bot")["host"]
    time.sleep(1.5)
    assert host and read("show", "bot")["host"] == host
    settings.write_text("headless_idle_timeout_seconds=1\n")
    until(lambda: not read("show", "bot")["host"])
    settings.write_text("headless_idle_timeout_seconds=3600\n")
    run("send", "bot", "again", "--wait")
    time.sleep(1.5)
    assert read("show", "bot")["host"]
    # A broken file means the defaults to a running Thread, never a sudden close.
    settings.write_text("headless_idle_timeout_seconds=\n")
    time.sleep(1.5)
    settings.write_text("headless_idle_timeout_seconds=3600\n")
    assert read("show", "bot")["host"]


def limit_hook():
    _, write = project("alpha")
    script = config / "spawn"
    script.write_text('#!/bin/sh\n"$REGENT_CLI" create -H none --name "$1" $2 $3 2>> "$REGENT_HOME/spawn-$1"\n')
    script.chmod(0o700)
    lead = thread("lead", "alpha")
    thread("first", "alpha", "--parent", "alpha:lead")
    write("max_live_children=1\n[roles.seed.hooks.post-create]\n"
          f"named=['{script}', 'named', '--parent', '{lead}']\n"
          f"free=['{script}', 'free', '--no-parent']\nfree2=['{script}', 'free2', '--no-parent']\n")
    seed = thread("seed", "alpha", "--role", "seed")

    def done():
        jobs = read("show", seed)["hooks"]
        return len(jobs) == 3 and all(j["ended"] for j in jobs)
    until(done)
    # A hook that names no parent has no limit. The parent it names has one.
    assert {"free", "free2"} <= set(names()) and "named" not in names(), names()
    assert "max_live_children (1) refuses this create" in (home / "spawn-named").read_text()


if __name__ == "__main__":
    globals()[sys.argv[1]]()
