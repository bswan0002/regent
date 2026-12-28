"""What a run of e2e.sh leaves behind, in copies of the checkout that have a few tests of their own."""
import os
from pathlib import Path
import shutil
import subprocess
from scratch import home, until

source = (Path(__file__).parent / "e2e.sh").read_text()
start = "\nfailures=0 skipped=\n"
assert source.count(start) == 1
flows = """
test_passes() { mkdir "$REGENT_HOME"; }
test_breaks() { mkdir "$REGENT_HOME"; echo evidence > "$REGENT_HOME/log"; fail forced; }
test_holds() { touch "$TMPDIR/holding"; until_ok 60 test -e "$TMPDIR/release"; fail released; }
"""
tmp = home / "tmp"
tmp.mkdir()


def checkout(name):
    tests = home / name / "tests"
    tests.mkdir(parents=True)
    (tests / "e2e.sh").write_text(source.replace(start, start + flows))
    regent = tests / "regent"
    regent.write_text("#!/bin/sh\n")
    regent.chmod(0o755)
    return ["/bin/sh", str(tests / "e2e.sh"), str(regent)]


env = {k: v for k, v in os.environ.items() if k != "REGENT_E2E"}
env["TMPDIR"] = str(tmp)


def runs():
    return {p for p in tmp.iterdir() if p.name.startswith("regent-e2e.")}


def left(script, *tests, code=1, **more):
    """The directory that this run adds, and what it printed."""
    before = runs()
    done = subprocess.run([*script, *tests], env=dict(env, **more), text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, timeout=30)
    assert bool(done.returncode) == code, done.stdout  # GNU xargs has 123 for a failure, and BSD 1.
    new = runs() - before
    assert len(new) == code, (new, done.stdout)
    return (new.pop() if new else None), done.stdout


ours, theirs = checkout("a checkout"), checkout("a checkout\n")

# A failed run keeps the store and the output of what failed, and says where. One that passes keeps nothing.
left(ours, "passes", code=0)
failed, said = left(ours, "breaks", "passes")
assert f"(store: {failed}/breaks)" in said and "FAILED: forced" in said and f"kept {failed}\n" in said, said
assert (failed / "breaks/log").read_text() == "evidence\n" and "forced" in (failed / "breaks.out").read_text()
assert not (failed / "passes").exists() and not (failed / "profile-passes").exists()

# These are older than the newest ten, and yet not this checkout's to remove, or in use.
foreign, _ = left(theirs, "breaks")
unmarked = tmp / "regent-e2e.before"
(unmarked / "breaks").mkdir(parents=True)
elsewhere = home / "elsewhere"
shutil.copytree(failed, elsewhere)
link = tmp / "regent-e2e.linked"
link.symlink_to(elsewhere)
borrowed = tmp / "regent-e2e.borrowed"
borrowed.mkdir()
(borrowed / ".checkout").symlink_to(elsewhere / ".checkout")
visited, _ = left(ours, "breaks")
visitors = [subprocess.Popen(["sleep", "120"], cwd=path) for path in (visited / "breaks", borrowed)]
# Nobody can say who is in here.
closed, _ = left(ours, "breaks")
(closed / "breaks").chmod(0)
# This run is between two tests: the first has ended, and only the run itself still has its directory in use.
stopping = home / "stopping"
stopping.write_text('#!/bin/sh\ntouch "$TMPDIR/holding"\n'
                    'n=600; until [ -e "$TMPDIR/release" ] || [ $n = 0 ]; do n=$((n - 1)); sleep .1; done\n')
stopping.chmod(0o755)
before = runs()
running = subprocess.Popen([*ours[:2], str(stopping), "passes"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    until(lambda: (tmp / "holding").exists())
    live, = runs() - before
    (tmp / "holding").unlink()
    # A run that was killed goes on in its tests, and is over when they are.
    before = runs()
    orphaned = subprocess.Popen([*ours, "holds"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    until(lambda: (tmp / "holding").exists())
    killed, = runs() - before
    orphaned.kill()
    orphaned.wait()

    # When lsof fails, nothing goes.
    broken = home / "broken"
    broken.mkdir()
    (broken / "lsof").write_text("#!/bin/sh\necho 1\nexit 1\n")
    (broken / "lsof").chmod(0o755)
    many = [left(ours, "breaks", PATH=f"{broken}:{env['PATH']}")[0] for _ in range(11)]
    others = {foreign, unmarked, link, borrowed, closed, visited, live, killed}
    assert runs() == {failed, *others, *many}
    assert shutil.which("lsof"), "e2e.sh removes old runs only where there is an lsof"
    last, _ = left(ours, "breaks")
    assert runs() == {*others, *many[2:], last} and (closed / ".checkout").exists()
finally:
    (tmp / "release").touch()
    (closed / "breaks").chmod(0o700)
    for visitor in visitors:
        visitor.kill()
        visitor.wait()
    assert running.wait(20) == 0

# Once nobody is there, the next run removes them. What was never ours is as it was.
until(lambda: "released" in (killed / "holds.out").read_text())
left(ours, "passes", code=0)
until(lambda: left(ours, "passes", code=0) and not {closed, visited, live, killed} & runs())
assert runs() == {foreign, unmarked, link, borrowed, *many[3:], last}
assert (elsewhere / "breaks/log").exists() and (foreign / "breaks/log").exists() and (unmarked / "breaks").exists()
