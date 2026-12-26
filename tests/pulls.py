"""A git checkout with an offline, read-only gh fixture on its daemon's PATH."""
import json
import os
from pathlib import Path
from scratch import config, git, home, read, repo, run, until

bin_dir = home / "bin"
bin_dir.mkdir()
os.environ.update(HOME=str(home / "profile"), PATH=f"{bin_dir}:{os.environ['PATH']}",
                  PR_FIXTURE=str(home), GH_CONFIG_DIR=str(home / "gh-config"))
for name in ("GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"):
    os.environ.pop(name, None)
gh = bin_dir / "gh"
gh.write_text(r'''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
home = Path(os.environ["PR_FIXTURE"])
assert sys.argv[1:7] == ["api", "--include", "--hostname", "github.com", "--method", "GET"]
path = sys.argv[7]
with (home / "reads").open("a") as f:
    f.write(path + "\n")
if (home / "limit").exists():
    print("HTTP/2.0 429 Too Many Requests\nRetry-After: 120\n\n{}")
    sys.exit(1)
print("HTTP/2.0 200 OK\nContent-Type: application/json\n")
if path == "/repos/other/project/pulls/42":
    print((home / "linked").read_text())
else:
    assert path == "/repos/acme/demo/pulls?state=all&per_page=100&head=acme%3Atopic%2Fone", path
    print((home / "candidates").read_text())
''')
gh.chmod(0o700)
hook = config / "changes"
hook.write_text('#!/bin/sh\ncat >> "$PR_FIXTURE/events"\n')
hook.chmod(0o700)
(config / "config.toml").write_text('[hooks]\npost-pr-change="changes"\n')
root = repo(home / "root")
git(root, "remote", "add", "origin", "git@github.com:ignored/fork.git")
git(root, "remote", "add", "upstream", "https://github.com/acme/demo.git")
run("project", "add", str(root))


def pr(num, draft=False, head="topic/one", user="acme", repo="acme/demo", state="open", title="Review"):
    return dict(number=num, title=title, state=state, draft=draft, updated_at="2026-01-01T00:00:00Z",
                merged_at=None, closed_at=None, head=dict(ref=head, repo=dict(full_name=repo, owner=dict(login=user))),
                base=dict(ref="main"))


def respond(*candidates):
    (home / "candidates").write_text(json.dumps(candidates))


def changes():
    events = home / "events"
    if not events.exists():
        return []
    return [json.loads(line)["pullRequest"] for line in events.read_text().splitlines()]


def info(ident):
    return read("show", ident)["reviews"]


def current(ident):
    def checked():
        a = read("show", ident)
        return a["reviews"] if not a["reviews"]["job"] and not a["reviews"]["stale"] and all(h["ended"] for h in a["hooks"]) else None
    return until(checked)


def refresh(ident):
    run("pr", "refresh", ident)
    return current(ident)


respond(pr(8, draft=True), pr(9, head="other"), pr(10, user="fork"), pr(11, repo="fork/demo"),
        dict(pr(12, state="closed"), closed_at="2024-01-01T00:00:00Z"))
own = read("create", "-H", "none", "--project", "root", "--name", "owner", "--isolation", "isolated", "--branch", "topic/one")["id"]
until(lambda: info(own)["next"])
initial = current(own)
assert not initial["error"], initial
assert initial["pulls"][0]["number"] == 8 and initial["pulls"][0]["state"] == "draft", initial
assert len(changes()) == 1 and changes()[0]["previousState"] is None
child = read("create", "--parent", own, "-H", "none", "--name", "child")["id"]
assert "#8 draft" in run("list", "--all")
respond(pr(8, draft=True, title="Updated title"))
assert refresh(own)["pulls"][0]["title"] == "Updated title"
respond()
assert not refresh(own)["pulls"]
respond(pr(8, draft=True))
refresh(own)
assert len(changes()) == 1
respond(pr(8))
run("send", child, "--ask", "finish")
run("next", child)
run("settle", child, data="done")
until(lambda: len(changes()) == 2)
assert changes()[1]["previousState"] == "draft" and changes()[1]["state"] == "open"
assert read("hooks", "test", "post-pr-change", own)[0]["input"]["pullRequest"] == changes()[1]
(home / "linked").write_text(json.dumps(pr(42, head="other", user="other", repo="other/project")))
run("pr", "link", child, "https://github.com/other/project/pull/42/files")
assert current(child)["linked"]["number"] == 42
assert refresh(child)["linked"]["state"] == "open"
assert "#42 open" in run("list", "--all")
run("pr", "unlink", child)
assert "#42" not in run("list", "--all")
assert len(changes()) == 2
# Refreshing the child also queued its owner. If that read met the limit, the next
# refresh would rightly wait out the backoff.
current(own)
(home / "limit").touch()
limited = refresh(own)
assert limited["error"] and limited["next"] > initial["pulls"][0]["updated"]
assert limited["pulls"][0]["state"] == "open"
(home / "limit").unlink()
respond(dict(pr(8, state="closed"), merged_at="2099-01-01T00:00:00Z"))
assert refresh(own)["pulls"][0]["state"] == "merged"
assert len(changes()) == 3
run("daemon", "restart")
assert refresh(own)["pulls"][0]["state"] == "merged"
assert len(changes()) == 3
run("pr", "refresh")
run("pr", "link", child, "https://user@github.com/path/project/pull/42", fail=True)
