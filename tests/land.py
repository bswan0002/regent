"""scripts/land.sh against a scripted gh: it merges only the commit that Check passed on."""
import json
import os
from pathlib import Path
import subprocess
from scratch import home

script = Path(__file__).resolve().parents[1] / "scripts/land.sh"
bin_dir = home / "bin"
bin_dir.mkdir()
os.environ.update(PATH=f"{bin_dir}:{os.environ['PATH']}", GH_FIXTURE=str(home))
# Each `gh pr checks` takes the next answer, and the last one stays. A merge must name the head.
(bin_dir / "gh").write_text(r'''#!/usr/bin/env python3
import json, os, subprocess, sys
from pathlib import Path
home = Path(os.environ["GH_FIXTURE"])
args = sys.argv[1:]
pr = json.loads((home / "pr").read_text())
def out(value):
    subprocess.run(["jq", "-r", args[args.index("-q") + 1]], input=json.dumps(value), text=True, check=True)
assert args[0] == "pr" and args[2] == "7", args
if args[1] == "view":
    out({k: pr[k] for k in args[args.index("--json") + 1].split(",")})
elif args[1] == "checks":
    assert "--required" not in args, "the branch may require nothing"
    answer = pr["checks"].pop(0) if len(pr["checks"]) > 1 else pr["checks"][0]
    pr["headRefOid"] = pr.pop("pushed", pr["headRefOid"])
    (home / "pr").write_text(json.dumps(pr))
    if not answer:
        sys.exit("no checks reported on the 'topic' branch")
    fields = args[args.index("--json") + 1].split(",")
    out([{k: check[k] for k in fields} for check in answer])
else:
    assert args[1:] == ["merge", "7", "--squash", "--match-head-commit", pr["headRefOid"]], args
    pr.update(state="MERGED", mergeCommit=dict(oid="squashed"))
    (home / "pr").write_text(json.dumps(pr))
''')
(bin_dir / "sleep").write_text("#!/bin/sh\n")
for tool in ("gh", "sleep"):
    (bin_dir / tool).chmod(0o700)


def check(name, bucket, event="pull_request", workflow="CI"):
    return dict(name=name, bucket=bucket, event=event, workflow=workflow)


def land(*checks, options=(), commit=(), **pr):
    (home / "pr").write_text(json.dumps(
        dict(dict(state="OPEN", headRefOid="tested", mergeCommit=None, checks=checks or [[]]), **pr)))
    done = subprocess.run([script, *options, "7", *commit], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    return done.returncode, done.stdout + done.stderr, json.loads((home / "pr").read_text())["state"]


tests, passed = check("e2e", "pass"), check("Check", "pass")

# GitHub lists nothing for a moment after a push, and Check only once the jobs it waits for have ended.
code, said, state = land([], [check("e2e", "pending")], [tests], [tests, check("Check", "pending")], [tests, passed])
assert code == 0 and state == "MERGED" and "merged squashed" in said, said
assert land(state="MERGED", mergeCommit=dict(oid="squashed"))[:2] == (0, "merged squashed\n")
assert land(state="CLOSED")[0] == 1

code, said, state = land([tests, passed], options=["--check"])
assert code == 0 and state == "OPEN" and "tested" in said, said

for name, checks in dict(
    red=[tests, check("Check", "fail")],
    failed_part=[check("e2e", "fail"), check("code", "pending")],
    cancelled=[check("Check", "cancel")],
    beside_a_red_one=[passed, check("Other", "fail", workflow="Else")],
).items():
    code, said, state = land(checks, [tests, passed])
    assert code == 1 and state == "OPEN" and "#7 is red" in said, (name, code, said)

# None of these is Check's word, so it still waits when the red one comes.
for name, checks in dict(
    unfinished=[passed, check("Other", "pending", workflow="Else")],
    skipped=[check("Check", "skipping")],
    missing=[tests],
    of_a_push=[check("Check", "pass", event="push")],
    of_another_workflow=[check("Check", "pass", workflow="Else")],
).items():
    code, said, state = land(checks, [check("Check", "fail")])
    assert code == 1 and state == "OPEN" and "#7 is red" in said, (name, code, said)
code, said, state = land([])
assert code == 1 and state == "OPEN" and "no Check on #7" in said, said

# The commit that someone tested on a Mac is the only one to merge.
code, said, state = land([tests, passed], commit=["tested"])
assert code == 0 and state == "MERGED", said
code, said, state = land([tests, passed], commit=["older"])
assert code == 1 and state == "OPEN" and "not older" in said, said

# A push while it waited: what passed may not be the commit it began with.
code, said, state = land([tests, passed], pushed="newer")
assert code == 1 and state == "OPEN" and "newer" in said, said
