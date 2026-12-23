"""Real worktrees, always under the test store. No network or user git settings."""
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import sys

from scratch import config, git, home, read, repo, run, until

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


{"simple": simple, "branches": branches, "multi": multi, "commands": commands, "wt": wt}[sys.argv[1]]()
