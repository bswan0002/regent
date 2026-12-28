"""scripts/land.sh against a scripted gh: it merges only the commit whose CI run passed."""
import json
import os
from pathlib import Path
import subprocess
from scratch import gone, home, until

script = Path(__file__).resolve().parents[1] / "scripts/land.sh"
bin_dir = home / "bin"
bin_dir.mkdir()
os.environ.update(PATH=f"{bin_dir}:{os.environ['PATH']}", GH_FIXTURE=str(home))
# Each poll of the run takes the next step, and the last one stays. A step is the run's state, or None
# when GitHub has no run yet, or "error". Its `then` changes the pull request, as someone else could.
(bin_dir / "gh").write_text(r'''#!/usr/bin/env python3
import json, os, subprocess, sys
from pathlib import Path
home = Path(os.environ["GH_FIXTURE"])
args = sys.argv[1:]
pr = json.loads((home / "pr").read_text())
def save(**fields):
    (home / "pr").write_text(json.dumps(dict(pr, **fields)))
def out(value):
    keep = args[args.index("--json") + 1].split(",")
    subprocess.run(["jq", "-r", args[args.index("-q") + 1]], input=json.dumps({k: value[k] for k in keep}), text=True, check=True)
if args[:3] == ["pr", "view", "7"]:
    out(pr)
elif args[:2] == ["api", "--paginate"]:
    assert args[2:] == ["--slurp", "repos/{owner}/{repo}/pulls/7/files"], args
    assert pr["state"] == "MERGED"
    if pr["files"] == "hang":
        # A child of gh that lives on keeps its output open.
        child = subprocess.Popen(["/bin/sleep", "60"])
        (home / "child").write_text(str(child.pid))
        child.wait()
    if pr["files"] == "error":
        sys.exit("HTTP 502")
    print(json.dumps(pr["files"]))
elif args[:2] == ["pr", "list"]:
    if pr["others"] == "error":
        sys.exit("HTTP 502")
    fields = args[args.index("--json") + 1].split(",")
    print(json.dumps([{k: other[k] for k in fields} for other in pr["others"]]))
elif args[0] == "api":
    assert args[1] == "repos/{owner}/{repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=tested", args
    pr["polls"] += 1
    step = pr["runs"].pop(0) if len(pr["runs"]) > 1 else pr["runs"][0]
    if step == "error":
        save()
        sys.exit("HTTP 502")
    save(**(step[2] if step and len(step) > 2 else {}))
    # Newest first. The same commit is also the head of another pull request, where CI passed.
    runs = [dict(status="completed", conclusion="success", pull_requests=[dict(number=8)])]
    if step:
        runs += [dict(status=step[0], conclusion=step[1], pull_requests=[dict(number=7)]),
                 dict(status="completed", conclusion="success", pull_requests=[dict(number=7)])]
    subprocess.run(["jq", "-r", args[args.index("-q") + 1]], input=json.dumps(dict(workflow_runs=runs)), text=True, check=True)
else:
    assert args == ["pr", "merge", "7", "--squash", "--match-head-commit", "tested"], args
    if pr["headRefOid"] != "tested" or pr["isDraft"]:
        sys.exit("refused")
    save(state="MERGED", mergeCommit=dict(oid="squashed"))
''')
# A clock that only `sleep` moves, `rate` times as far as it was asked.
(bin_dir / "sleep").write_text('#!/bin/sh\necho $(($(cat "$GH_FIXTURE/clock") + $1 * $(cat "$GH_FIXTURE/rate"))) > "$GH_FIXTURE/next"\n'
                               'mv "$GH_FIXTURE/next" "$GH_FIXTURE/clock"\n')
(bin_dir / "date").write_text('#!/bin/sh\ncat "$GH_FIXTURE/clock"\n')
for tool in ("gh", "sleep", "date"):
    (bin_dir / tool).chmod(0o700)


def land(*runs, options=(), commit=(), rate=1, **pr):
    (home / "clock").write_text("1000\n")
    (home / "rate").write_text(f"{rate}\n")
    (home / "pr").write_text(json.dumps(dict(dict(
        number=7, state="OPEN", headRefOid="tested", mergeCommit=None, isDraft=False, polls=0, runs=runs or [None],
        files=[[]], others=[]), **pr)))
    done = subprocess.run([script, *options, "7", *commit], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, timeout=60)
    after = json.loads((home / "pr").read_text())
    return done.returncode, (done.stderr + done.stdout).strip(), after["state"], after["polls"]


passed, busy, red = ["completed", "success"], ["in_progress", ""], ["completed", "failure"]
merged = dict(state="MERGED", mergeCommit=dict(oid="squashed"))

# A run takes a moment to appear, GitHub may fail to answer, and a rerun is busy again.
assert land(None, "error", busy, passed) == (0, "HTTP 502\nmerged squashed", "MERGED", 4)
assert land(passed, commit=["tested"])[:3] == (0, "merged squashed", "MERGED")
assert land(**merged) == (0, "merged squashed", "MERGED", 0)
assert land(["in_progress", "", merged])[:3] == (0, "merged squashed", "MERGED")

# Only a run that passed will do.
for conclusion in ("failure", "cancelled", "skipped", "timed_out"):
    code, said, state, _ = land(busy, ["completed", conclusion], passed)
    assert code == 1 and state == "OPEN" and conclusion in said, (conclusion, said)

# It gives up on a run that never comes or never ends.
code, said, state, polls = land(rate=10)
assert code == 1 and state == "OPEN" and "no CI run" in said and polls == 4, (said, polls)
code, said, state, polls = land(busy, rate=60)
assert code == 1 and state == "OPEN" and "30 minutes" in said and polls == 3, (said, polls)

# --check merges nothing, and a merge that already happened is no pass.
assert land(passed, options=["--check"])[:3] == (0, "Check passed on tested", "OPEN")
assert land(red, options=["--check"], **merged)[0] == 1
assert land(passed, options=["--check"], **merged)[:2] == (0, "Check passed on tested")

# Any head but the one that was tested is refused: at once, when merged, and after a push while it waited.
for options in ([], ["--check"]):
    for pr in ({}, merged):
        code, said, _, polls = land(passed, options=options, commit=["older"], **pr)
        assert code == 1 and "not older" in said and polls == 0, said
    code, said, state, _ = land(["in_progress", "", dict(headRefOid="newer")], passed, options=options)
    assert code == 1 and state == "OPEN" and "newer" in said, said

assert land(passed, state="CLOSED")[0] == 1
# An address could name another repository than the one whose runs it reads.
elsewhere = subprocess.run([script, "https://github.com/other/repo/pull/7"], capture_output=True, text=True, timeout=9)
assert elsewhere.returncode == 2 and "usage" in elsewhere.stderr, elsewhere
assert land(passed, isDraft=True)[::2] == (1, "OPEN")
# A merge that GitHub reports without its commit is not one to report.
code, said, *_ = land(state="MERGED")
assert code == 1 and "merged" not in said, said


# Once it is merged, it names who else changes the same files. No answer to that makes the merge a failure.
def other(number, *paths, total=None):
    return dict(number=number, headRefName=f"branch-{number}", changedFiles=total or len(paths),
                files=[dict(path=path) for path in paths])


files = [[dict(filename="src/a.blood"), dict(filename="b\n  #1 c")], [dict(filename="new", previous_filename="old")]]
for start in ([passed], []):
    code, said, *_ = land(*start, **({} if start else merged), files=files, others=[
        other(7, "src/a.blood"), other(8, "src/a.blood.md", "a.blood", "b"), other(9, "README.md", "src/a.blood", total=101),
        other(10, "old", "b\n  #1 c"), other(11, "x", total=101)])
    assert code == 0 and said.splitlines() == [
        "merged squashed", "open pull requests that change the same files:", "  #9 branch-9: src/a.blood",
        '  #10 branch-10: old, "b\\n  #1 c"',
        "open pull requests too large to compare in full:", "  #11 branch-11: none of the first 1 of 101 files"], said
many = [f"f{n}" for n in range(8)]
assert land(**merged, files=[[dict(filename=name) for name in many]], others=[other(9, *many)])[1].endswith(
    "  #9 branch-9: f0, f1, f2, f3, f4 and 3 more")
unknown = "merged squashed\ncould not look for open pull requests that change the same files"
for pr in (dict(files="error"), dict(files="hang"), dict(others="error")):
    assert land(**merged, **pr)[:2] == (0, unknown), pr
until(lambda: gone(int((home / "child").read_text())))
# Whoever reads the output may stop at the first line.
for pr in (dict(files=files, others=[other(9, "old")]), dict(files="error")):
    land(**merged, **pr)
    with subprocess.Popen([script, "7"], stdout=subprocess.PIPE, text=True) as early:
        assert early.stdout.readline() == "merged squashed\n"
        early.stdout.close()
        assert early.wait(timeout=30) == 0, pr
# What is not merged is not looked at.
assert land(passed, options=["--check"], files="error")[1] == "Check passed on tested"
