"""Real worktrees, always under the test store. No network or user git settings."""
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import sys

from scratch import cli, config, git, home, read, repo, run, until

profile = home / "profile"
profile.mkdir()
for key, path in {"HOME": profile, "XDG_CONFIG_HOME": profile / "config", "XDG_STATE_HOME": profile / "state",
                  "XDG_CACHE_HOME": profile / "cache", "XDG_DATA_HOME": profile / "data"}.items():
    os.environ[key] = str(path)
for key in list(os.environ):
    if key.startswith(("WORKTRUNK_", "WT_")):
        os.environ.pop(key)

root = home / "source space"
name = "example"
project = config / "projects/example.toml"


def declare():
    run("project", "add", str(root), "--name", name)


def make(thread, *args, **opts):
    if opts.get("fail"):
        return run("create", "-H", "none", "--project", name, "--isolation", "isolated",
                   "--name", thread, *args, **opts)
    target = read("create", "-H", "none", "--project", name, "--isolation", "isolated",
                  "--name", thread, *args, **opts)
    return read("show", target["id"])


def changed(path):
    (path / "sample").write_text("changed\n")
    git(path, "commit", "-am", "changes")
    return git(path, "rev-parse", "HEAD")


def branch(path):
    return git(path, "branch", "--show-current")


def simple():
    repo(root)
    declare()
    a = make("worker")
    path = Path(a["dir"])
    assert branch(path) == "worker" and a["checkout"]["state"] == "ready", a
    tip = changed(path)
    child = make("child", "--parent", a["id"])
    subdir = Path(child["dir"])
    assert git(subdir, "rev-parse", "HEAD") == tip
    run("rename", child["id"], "renamed")
    assert branch(subdir) == "renamed"
    run("archive", child["id"])
    assert not subdir.exists()
    run("unarchive", child["id"])
    assert branch(subdir) == "renamed" and git(subdir, "rev-parse", "HEAD") == tip
    run("archive", a["id"])
    assert not subdir.exists()
    assert path.exists() and "unpushed" in read("show", a["id"])["checkout"]["reason"]
    notice, = [item for item in read("_inbox")["items"] if item["kind"] == "workspace" and item["thread"] == a["id"]]
    assert "unpushed" in notice["summary"]
    run("workspace", "rm", a["id"])
    assert not path.exists() and git(root, "rev-parse", "worker") == tip
    assert not any(item["id"] == notice["id"] for item in read("_inbox")["items"])
    run("unarchive", a["id"])
    assert git(path, "rev-parse", "HEAD") == tip
    (path / "local").write_text("unsaved")
    run("archive", a["id"])
    run("workspace", "rm", a["id"], fail=True)
    assert (path / "local").read_text() == "unsaved"
    run("workspace", "rm", a["id"], "--force")
    assert not path.exists() and git(root, "rev-parse", "worker") == tip
    assert not any(item["id"] == notice["id"] for item in read("_inbox")["items"])
    run("unarchive", a["id"])
    shared = read("create", "--parent", a["id"], "--name", "shared", "-H", "none")
    run("set", shared["id"], "--no-parent")
    assert read("show", shared["id"])["dir"] == str(path)
    run("archive", a["id"])
    assert "using" in read("show", a["id"])["checkout"]["reason"]
    run("workspace", "rm", a["id"], "--force", fail=True)
    run("archive", shared["id"])
    run("workspace", "rm", a["id"], "--force")
    assert not path.exists()


def branches():
    repo(root)
    declare()
    assert "main checkout" in make("main-copy", "--branch", "main", fail=True)
    git(root, "branch", "feature/topic")
    a = make("one", "--branch", "feature/topic")
    assert branch(Path(a["dir"])) == "feature/topic"
    run("rename", a["id"], "new")
    assert branch(Path(a["dir"])) == "feature/topic"
    make("two", "--branch", "feature/topic", fail=True)
    make("bad", "--branch", "feature", fail=True)
    make("bad", "--branch", "../escape", fail=True)
    b = make("feature")
    assert b["name"] == b["branch"] == "feature-2"
    other = home / "existing"
    git(root, "worktree", "add", "-b", "owned", str(other))
    c = make("adopt", "--branch", "owned")
    assert Path(c["dir"]) == other
    (other / "user").write_text("do not lose")
    run("archive", c["id"])
    assert (other / "user").read_text() == "do not lose"
    git(other, "switch", "-c", "elsewhere")
    run("workspace", "rm", c["id"], "--force", fail=True)
    assert (other / "user").read_text() == "do not lose"
    # A pushed change can be recovered. Keep its branch until integrated.
    tip = changed(Path(b["dir"]))
    git(root, "update-ref", "refs/remotes/fixture/feature-2", tip)
    run("archive", b["id"])
    assert not Path(b["dir"]).exists()
    assert git(root, "rev-parse", b["branch"]) == tip
    # A squash merge is integrated even though it is not an ancestor.
    d = make("squash")
    changed(Path(d["dir"]))
    git(root, "merge", "--squash", "squash")
    git(root, "commit", "-m", "combine")
    run("archive", d["id"])
    assert not Path(d["dir"]).exists()
    git(root, "rev-parse", "--verify", "refs/heads/squash", fail=True)


def multi():
    repos = [repo(root / "api"), repo(root / "ui")]
    declare()
    project.write_text('repos=["api", "ui"]\n' + project.read_text())
    a = make("multi")
    base = Path(a["dir"])
    assert [branch(base / r.name) for r in repos] == ["multi", "multi"]
    git(repos[1], "branch", "taken")
    run("rename", a["id"], "taken", fail=True)
    assert read("show", a["id"])["name"] == "multi"
    assert [branch(base / r.name) for r in repos] == ["multi", "multi"]
    run("rename", a["id"], "new")
    assert [branch(base / r.name) for r in repos] == ["new", "new"]
    (base / "ui/local").write_text("keep")
    run("archive", a["id"])
    assert (base / "api/sample").exists() and (base / "ui/local").exists()
    (base / "ui/local").unlink()
    run("workspace", "rm", a["id"])
    assert not base.exists()
    run("unarchive", a["id"])
    assert [branch(base / r.name) for r in repos] == ["new", "new"]
    # Force the second checkout to fail after the first succeeds.
    git(repos[1], "branch", "collision/child")
    make("rollback", "--branch", "collision", fail=True)
    assert not (home / "source space.collision/api").exists()
    git(repos[0], "rev-parse", "--verify", "refs/heads/collision", fail=True)
    # Failure in only one target leaves a working handle for its siblings.
    targets = [{"task": "task", "name": n, "branch": b} for n, b in [("working", "work"), ("broken", "main")]]
    out = read("create", "-H", "none", "--project", name, "--isolation", "isolated", "--targets", "-", data=json.dumps(targets))
    assert out["batch"] and not out["targets"][0]["error"] and out["targets"][1]["error"]
    assert read("show", out["targets"][1]["id"])["archived"]
    def claim(thread):
        return run("create", "-H", "none", "--project", name, "--isolation", "isolated", "--name", thread)
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        created = list(pool.map(claim, ["first", "second", "third", "fourth"]))
    assert len(set(created)) == 4
    assert branch(home / "source space.fourth/ui") == "fourth"


def commands():
    repo(root)
    declare()
    old = git(root, "rev-parse", "HEAD")
    changed(root)
    local = root / ".regent.toml"
    local.write_text('[workspace]\ncreate="touch unsafe"\n')
    assert "unknown key create" in make("invalid", fail=True)
    run("create", "--project", name, "-H", "none")
    assert not (root / "unsafe").exists()
    local.write_text(f'[workspace]\nbase="{old}"\n')
    a = make("before")
    assert git(Path(a["dir"]), "rev-parse", "HEAD") == old
    run("archive", a["id"])
    project.write_text(project.read_text() + r"""
[workspace]
create = '''
set -eu
test "$REGENT_PROJECT_ROOT" = "$PWD"
test "$REGENT_WORKSPACE_THREAD" = "$REGENT_WORKSPACE_BRANCH"
test "$REGENT_WORKSPACE_REPOS" = "$PWD"
touch started
sleep .8
git worktree add -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE"
echo "created"
echo "$REGENT_WORKSPACE_SUGGESTED_PATH"
'''
remove = '''
set -eu
git worktree remove "$REGENT_WORKSPACE_PATH"
echo removed > removed
'''
restore = '''
set -eu
test "$REGENT_WORKSPACE_PATH" = "$PWD"
test ! -e "$REGENT_PROJECT_ROOT/broken"
echo restored > restored
'''
""")
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        pending = pool.submit(make, "command")
        until(lambda: (root / "started").exists())
        # The daemon stays responsive during an external workspace command.
        assert read("list", "--all")
        assert not pending.done()
        assert "waiting for" in run("archive", "example:command", "--if-idle", fail=2)
        assert "waiting for" in run("archive", "example:command", fail=True)
        run("daemon", "restart")
        thread = pending.result()
    path = Path(thread["dir"])
    assert git(path, "rev-parse", "HEAD") == old
    run("archive", thread["id"])
    assert not path.exists() and (root / "removed").exists()
    (root / "broken").touch()
    run("unarchive", thread["id"], fail=True)
    assert read("show", thread["id"])["archived"] and not path.exists()
    (root / "broken").unlink()
    run("unarchive", thread["id"])
    assert (path / "restored").exists()
    assert (root / "started").exists()


def wt():
    assert shutil.which("wt")
    repo(root)
    declare()
    project.write_text(project.read_text() + '\n[workspace]\npreset="wt"\n')
    a = make("wt-test")
    path = Path(a["dir"])
    assert home in path.resolve().parents and branch(path) == "wt-test"
    run("archive", a["id"])
    assert not path.exists()
    run("unarchive", a["id"])
    assert branch(path) == "wt-test"
    b = make("feat/topic")
    path = inside(b, home)
    assert branch(path) == "feat/topic" and read("show", f"{name}:feat/topic")["id"] == b["id"]
    run("archive", b["id"])
    assert not path.exists()


def scripts():
    """A role's own command and --workspace, from the human and from an agent."""
    repo(root)
    roles = config / "roles"
    roles.mkdir(parents=True)
    (roles / "worker.toml").write_text("""description = "Works in its own worktree."
workspace = 'git worktree add -q "../tree.$REGENT_NAME" -b "$REGENT_NAME" && echo "../tree.$REGENT_NAME"'
instructions = "Work."
""")

    def lifecycle(thread, actor=None):
        path = Path(thread["dir"])
        assert path == home / f"tree.{thread['name']}" and branch(path) == thread["name"] == thread["branch"], thread
        assert thread["checkout"]["state"] == "ready", thread
        (path / "local").write_text("unsaved")
        run("archive", thread["id"], actor=actor)
        assert (path / "local").read_text() == "unsaved"
        assert "uncommitted" in read("show", thread["id"])["checkout"]["reason"]
        (path / "local").unlink()
        run("unarchive", thread["id"])
        (path / thread["name"]).write_text("new\n")
        git(path, "add", ".")
        git(path, "commit", "-m", "changes")
        tip = git(path, "rev-parse", "HEAD")
        run("archive", thread["id"])
        assert path.exists() and "unpushed" in read("show", thread["id"])["checkout"]["reason"]
        run("workspace", "rm", thread["id"])
        assert not path.exists() and git(root, "rev-parse", thread["name"]) == tip
        run("unarchive", thread["id"])
        assert git(path, "rev-parse", "HEAD") == tip
        git(root, "merge", "--no-edit", thread["name"])
        run("archive", thread["id"])
        assert not path.exists()
        git(root, "rev-parse", "--verify", f"refs/heads/{thread['name']}", fail=True)

    caller = home / "caller.py"
    caller.write_text("""import json, os, subprocess, sys
call = {"name": "regent_create", "arguments": json.load(sys.stdin)}
lines = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": call}]
out = subprocess.run([os.environ["REGENT_CLI"], "_tools"], input="".join(json.dumps(x) + "\\n" for x in lines),
                     stdout=subprocess.PIPE, text=True, check=True).stdout
print(json.loads(out)["result"]["content"][0]["text"])
""")

    # Without a project, below the agent that asks. Then in a declared project.
    for declared in (False, True):
        if declared:
            declare()
        boss = read("create", "--name", "boss", "-H", "none", cwd=root)["id"]
        # The real tool server, with the credentials of a real turn.
        run("new", f"agent-{int(declared)}", "--", sys.executable, str(caller), cwd=root)
        target = {"role": "worker", "name": f"tool-{int(declared)}", "overrides": {"harness": "none"}}
        made = json.loads(run("send", f"agent-{int(declared)}", json.dumps(target), "--wait", cwd=root))
        assert made["name"] == target["name"], made
        lifecycle(read("show", made["id"]))
        made = read("create", "-r", "worker", "-H", "none", "--name", f"cli-{int(declared)}", actor=boss, cwd=root)
        assert read("show", made["id"])["parent"] == boss
        lifecycle(read("show", made["id"]))

    boss, = [t["id"] for t in read("list", "--all") if t["name"] == "boss" and t["project"]]
    # An agent's own command, over its role's too, and where the role's runs.
    own = 'git worktree add -q "../tree.$REGENT_NAME" -b "$REGENT_NAME"; echo "../tree.$REGENT_NAME"'
    for n, args in enumerate((["-w", own], ["-r", "worker", "-w", own], ["-r", "worker", "-d", str(root)])):
        made = read("create", "-H", "none", "--name", f"agents-{n}", *args, actor=boss, cwd=root)
        lifecycle(read("show", made["id"]), actor=boss)

    # A checkout supplies no role, and so no command, to anybody.
    marker = root / "injected"
    evil = home / "evil/.regent/roles"
    evil.mkdir(parents=True)
    (evil / "evil.md").write_text(f"---\nworkspace: touch '{marker}'; pwd\n---\n")
    (evil / "evil.toml").write_text(f"workspace = \"touch '{marker}'; pwd\"\n")
    for by in (None, boss):
        run("create", "-r", "evil", "-H", "none", "--no-parent", actor=by, cwd=home / "evil", fail=True)
    assert not marker.exists()

    # What the command itself runs is not the human's doing, and cannot cancel for them.
    theirs = run("send", boss, "--ask", "keep this", cwd=root)
    calls = f'export REGENT_HOME="{home}"; "{cli}" send human ' + '"$REGENT_NAME"; ' + f'"{cli}" cancel {theirs} 2>&1; ' + own
    anon = run("send", "boss", "--ask", "from nobody known", env={"REGENT_RUN": "one-variable"}, cwd=root)
    assert "only the requester" in run("cancel", anon, env={"REGENT_RUN": "one-variable"}, cwd=root, fail=True)
    for by, sender in ((boss, "unidentified agent"), (None, "human")):
        read("create", "-H", "none", "--name", f"calls-{sender[0]}", "-w", calls, actor=by, cwd=root)
        said, = [m for m in read("inbox", "--all")["messages"] if m["body"] == f"calls-{sender[0]}"]
        assert said["from"] == sender, said
        assert read("show", theirs)["state"] == ("Queued" if by else "Cancelled")
        run("archive", f"calls-{sender[0]}", cwd=root)

    # An isolation in the call replaces the role's command.
    shared = read("create", "-r", "worker", "-H", "none", "--isolation", "shared", actor=boss, cwd=root)
    assert read("show", shared["id"])["dir"] == str(root)
    run("archive", shared["id"])

    # The human's own command. A name that Regent picks avoids a branch left behind.
    mine = 'git worktree add -q "../tree.$REGENT_NAME" -b "$REGENT_NAME"; echo "../tree.$REGENT_NAME"'
    run("new", "own", "-H", "none", "-w", mine, cwd=root)
    lifecycle(read("show", "own", cwd=root))
    git(root, "branch", "worker-1")
    picked = read("create", "-r", "worker", "-H", "none", cwd=root)
    assert picked["name"] == "worker-2", picked
    git(root, "branch", "existing")
    old = read("create", "-H", "none", "--name", "old", "-w", "git worktree add -q ../old existing; echo ../old", cwd=root)
    # An existing branch outlives its Thread. Directories it did not make do too.
    run("rename", old["id"], "older")
    assert branch(home / "old") == "existing"
    run("archive", old["id"])
    assert not (home / "old").exists() and git(root, "rev-parse", "existing")
    for n, command in enumerate(["pwd", f"echo '{home}/tree.worker-2'", "mkdir -p ../plain; echo ../plain",
                                 "git worktree add -q --detach ../detached; echo ../detached"]):
        kept = read("create", "-H", "none", "--name", f"kept-{n}", "-w", command, cwd=root)
        where = Path(read("show", kept["id"])["dir"])
        run("archive", kept["id"])
        assert where.is_dir(), command
        run("unarchive", kept["id"])
        assert read("show", kept["id"])["dir"] == str(where)
        run("archive", kept["id"])
    run("archive", picked["id"])
    assert not (home / "tree.worker-2").exists()
    # A failure makes no live Thread, and the daemon answers while a command runs.
    for command in ("true", "exit 3", "echo /nowhere"):
        run("create", "-H", "none", "--name", "failed", "-w", command, cwd=root, fail=True)
        run("show", "failed", cwd=root, fail=True)
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        pending = pool.submit(read, "create", "-H", "none", "--name", "slow", "-w",
                              f"touch '{home}/begun'; sleep 1; {mine}", cwd=root)
        until(lambda: (home / "begun").exists())
        assert read("list", "--all") and not pending.done()
        run("daemon", "restart")
        lifecycle(read("show", pending.result()["id"]))


def foreign():
    """Worktrees that Regent did not make, and Threads named after branches."""
    repo(root)
    (root / "sub").mkdir()
    declare()
    mine = home / "mine"
    git(root, "worktree", "add", "-q", "-b", "feat/topic", str(mine))
    (mine / "sub").mkdir()
    run("new", "lead", "-H", "none", cwd=root)
    for cwd in (mine, mine / "sub"):
        assert [t["name"] for t in read("list", cwd=cwd)] == ["lead"]
        refused = run("create", "-H", "none", cwd=cwd, fail=True)
        assert f"{mine} is a worktree of project example" in refused and "--branch feat/topic" in refused, refused
    named = read("create", "-H", "none", "--project", name, cwd=mine)
    assert read("show", named["id"])["dir"] == str(root)
    # The advice works, and the Thread can have the branch's name.
    a = read("create", "-H", "none", "--isolation", "isolated", "--name", "feat/topic", "--branch", "feat/topic", cwd=mine)
    a = read("show", a["id"])
    assert a["project"] == name and a["dir"] == str(mine) and a["branch"] == "feat/topic"
    assert read("show", "feat/topic", cwd=mine)["id"] == read("show", f"{name}:feat/topic", cwd=home)["id"] == a["id"]
    run("send", "feat/topic", "hello", cwd=root)
    assert "hello" in run("next", "feat/topic", cwd=root)
    # A repository inside its project, from a worktree elsewhere, and unrelated ones.
    other = repo(home / "other")
    git(other, "worktree", "add", "-q", "-b", "side", str(home / "side"))
    for cwd in (other, home / "side", home):
        run("new", "outside", "-H", "none", cwd=cwd)
        t = read("show", "outside", cwd=cwd)
        assert t["project"] == "" and t["dir"] == str(cwd), t
        run("archive", t["id"])
    # A broken file still claims its worktrees. It never widens them to no project.
    text = project.read_text()
    project.write_text(text + "bogus=1\n")
    assert "bogus" in run("create", "-H", "none", cwd=mine, fail=True)
    project.write_text(text)

    # Regent's own branches. Names that would share a directory do not.
    b = make("feat/new")
    assert b["name"] == b["branch"] == branch(Path(b["dir"])) == "feat/new"
    assert b["dir"] == f"{root}.feat-new"
    c = make("feat-new")
    assert c["name"] == "feat-new-2"
    run("rename", b["id"], "ABC-12/new")
    assert branch(Path(b["dir"])) == "ABC-12/new"
    for t in (b, c):
        run("archive", t["id"])
        assert not Path(t["dir"]).exists()
    run("unarchive", b["id"])
    assert branch(Path(b["dir"])) == "ABC-12/new"
    for bad in ("../x", "a//b", "a/", "/a", "a:b", "a b", "human"):
        make(bad, fail=True)


def inside(thread, base):
    """The checkout is a directory of its own below `base`, wherever its name points."""
    path = Path(thread["dir"])
    assert path == path.resolve() and base in path.parents and path != root and root not in path.parents, thread
    for repo in thread["checkout"]["repos"]:
        assert Path(repo["path"]) == path or path in Path(repo["path"]).parents, repo
    return path


def slashes():
    """Names with a slash, through create, lookup, rename and cleanup by each provider."""
    base = home / "trees"
    base.mkdir()
    global root
    root = repo(base / "app")
    declare()

    def found(thread, ref):
        for args in ((ref,), (f"{name}:{ref}",), (thread["id"],)):
            assert read("show", *args, cwd=root)["id"] == thread["id"]
        mid = run("send", ref, "hello", cwd=root)
        assert mid and "hello" in run("next", ref, cwd=root)
        run("settle", ref, cwd=root, data="done")

    def gone(thread, before):
        run("archive", thread["id"])
        t = read("show", thread["id"])
        assert t["checkout"]["state"] == "removed", t
        assert sorted(p.name for p in base.iterdir()) == before
        git(root, "rev-parse", "--verify", f"refs/heads/{thread['branch']}", fail=True)

    before = sorted(p.name for p in base.iterdir())
    a = make("feat/deep/one")
    assert inside(a, base) == base / "app.feat-deep-one" and branch(Path(a["dir"])) == "feat/deep/one"
    found(a, "feat/deep/one")
    run("rename", a["id"], "fix/one")
    a = read("show", a["id"])
    found(a, "fix/one")
    gone(a, before)
    run("unarchive", a["id"])
    assert branch(inside(a, base)) == "fix/one"
    gone(a, before)

    # A role's command puts the name in a path, and git makes a directory for each part.
    (config / "roles").mkdir(exist_ok=True)
    (config / "roles/tree.toml").write_text("""
workspace = 'git worktree add -q "../tree.$REGENT_NAME" -b "$REGENT_NAME" && echo "../tree.$REGENT_NAME"'
""")
    run("new", "lead", "-H", "none", cwd=root)
    def role(thread, **opts):
        t = run("create", "-r", "tree", "-H", "none", "--name", thread, "--json", actor=lead, cwd=root, **opts)
        return t if opts.get("fail") else read("show", json.loads(t)["id"])
    lead = read("show", "lead", cwd=root)["id"]
    b, c = role("feat/deep/two"), role("feat/deep/three")
    assert inside(b, base) == base / "tree.feat/deep/two" and b["parent"] == lead
    found(b, "feat/deep/two")
    run("archive", b["id"])
    assert not Path(b["dir"]).exists() and Path(c["dir"]).is_dir()
    gone(c, before)
    run("unarchive", b["id"])
    assert branch(inside(b, base)) == "feat/deep/two"
    (base / "tree.feat/mine").write_text("keep")
    run("archive", b["id"])
    assert (base / "tree.feat/mine").read_text() == "keep" and not (base / "tree.feat/deep").exists()
    (base / "tree.feat/mine").unlink()
    (base / "tree.feat").rmdir()

    # No name leads out of the directory, however it is made.
    listing = sorted(str(p) for p in home.glob("*"))
    for bad in ("../out", "feat/../../out", "/out", "feat//out", "feat/./out", "feat/.git", "~/out", "feat\\out"):
        assert "invalid thread name" in make(bad, fail=True), bad
        assert "invalid thread name" in role(bad, fail=True), bad
        assert "invalid" in make("safe", "--branch", bad, fail=True), bad
    assert sorted(str(p) for p in home.glob("*")) == listing
    assert sorted(p.name for p in base.iterdir()) == before

    # Several repositories in one workspace.
    parts = [repo(base / "many/api"), repo(base / "many/ui")]
    root = base / "many"
    (config / "projects/many.toml").write_text(f'root="{root}"\nrepos=["api", "ui"]\n')
    m = read("create", "-H", "none", "--project", "many", "--isolation", "isolated", "--name", "feat/multi")
    m = read("show", m["id"])
    path = inside(m, base)
    assert path == base / "many.feat-multi" and [branch(path / r.name) for r in parts] == ["feat/multi"] * 2
    run("archive", m["id"])
    assert not path.exists()


def cycle():
    """Adding and removing a project again and again keeps every file and Thread."""
    repo(root)
    texts = []
    for n in range(4):
        declare()
        project.write_text(project.read_text() + f"# mine {n}\n")
        texts.append(project.read_text())
        a = make(f"kept-{n}")
        (Path(a["dir"]) / "local").write_text(str(n))
        run("project", "rm", name, fail=True)
        run("archive", a["id"])
        run("project", "rm", name)
        assert not project.exists()
        saved = sorted(project.parent.glob("example.toml.removed*"))
        assert sorted(p.read_text() for p in saved) == texts, saved
        assert (Path(a["dir"]) / "local").read_text() == str(n)
        # Git needs no project file to remove what it made.
        run("workspace", "rm", a["id"], fail=True)
        run("workspace", "rm", a["id"], "--force")
        assert not Path(a["dir"]).exists()
    declare()
    assert len([t for t in read("list", "--all", "--archived") if t["name"].startswith("kept-")]) == 4
    run("unarchive", a["id"])
    assert branch(Path(a["dir"])) == "kept-3"
    run("archive", a["id"])
    # Only the file knows a command provider's remove, so it stays while a workspace does.
    project.write_text(project.read_text() + """
[workspace]
create='git worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH"; echo "$REGENT_WORKSPACE_SUGGESTED_PATH"'
remove='git worktree remove --force "$REGENT_WORKSPACE_PATH"'
""")
    b = make("command")
    (Path(b["dir"]) / "local").write_text("mine")
    run("archive", b["id"])
    assert "workspace rm" in run("project", "rm", name, fail=True)
    run("workspace", "rm", b["id"], "--force")
    run("project", "rm", name)


{"simple": simple, "branches": branches, "multi": multi, "commands": commands, "wt": wt,
 "scripts": scripts, "cycle": cycle, "foreign": foreign, "slashes": slashes}[sys.argv[1]]()
