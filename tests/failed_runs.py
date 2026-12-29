"""What a run of e2e.sh leaves behind, in copies of the checkout that have a few tests of their own."""
import os
from pathlib import Path
import shutil
import signal
import subprocess
import time
from scratch import home, until

here = Path(__file__).parent
source = (here / "e2e.sh").read_text()
start = "\nfailures=0 skipped=\n"
assert source.count(start) == 1
flows = """
test_passes() { mkdir "$REGENT_HOME"; }
test_breaks() { mkdir "$REGENT_HOME"; echo evidence > "$REGENT_HOME/log"; fail forced; }
test_closes() { mkdir -p "$REGENT_HOME/closed/in"; ln -s "$TMPDIR/../outside" "$REGENT_HOME/link"; chmod 500 "$REGENT_HOME/closed"; fail forced; }
test_lingers() { (cd "$HOME" && exec sleep 2 > /dev/null 2>&1) & fail forced; }
test_holds() { touch "$TMPDIR/holding"; until_ok 60 test -e "$TMPDIR/release"; fail released; }
"""
tmp = home / "tmp"
tmp.mkdir()


def fill(root):
    tests = root / "tests"
    tests.mkdir(parents=True)
    (tests / "e2e.sh").write_text(source.replace(start, start + flows))
    shutil.copy(here / "runs.py", tests)
    regent = tests / "regent"
    regent.write_text("#!/bin/sh\n")
    regent.chmod(0o755)
    return root


def script(root):
    return ["/bin/sh", str(root / "tests/e2e.sh"), str(root / "tests/regent")]


env = {k: v for k, v in os.environ.items() if k != "REGENT_E2E"}
env["TMPDIR"] = str(tmp)
quiet = dict(env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def runs(*places):
    return {p for place in places or (tmp, ours / "build/e2e", theirs / "build/e2e") for p in place.glob("regent-e2e.*")}


def left(root, *tests, code=1, **more):
    """Where this run is kept, and what it printed."""
    before = {p.name for p in runs(tmp, root / "build/e2e")}
    done = subprocess.run([*script(root), *tests], env=dict(env, **more), text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, timeout=40)
    assert bool(done.returncode) == code, done.stdout  # GNU xargs has 123 for a failure, and BSD 1.
    new = [p for p in runs(tmp, root / "build/e2e") if p.name not in before]
    assert len(new) == code, (new, done.stdout)
    assert not new or f"kept {new[0]}, " in done.stdout, (new, done.stdout)
    return (new[0] if new else None), done.stdout


def gone(pid):
    """A container may have nobody to reap an orphan."""
    state = subprocess.run(["ps", "-o", "stat=", "-p", pid], stdout=subprocess.PIPE, text=True).stdout.strip()
    return not state or state.startswith("Z")


ours, theirs = fill(home / "a checkout"), fill(home / "a checkout\n")
mine = ours / "build/e2e"

# A failed run keeps the store and the output of what failed, in its checkout. One that passes keeps nothing.
left(ours, "passes", code=0)
assert not mine.exists()
failed, said = left(ours, "breaks", "passes")
assert failed.parent == mine and "FAILED: forced" in said, said
assert (failed / "breaks/log").read_text() == "evidence\n" and "forced" in (failed / "breaks.out").read_text()
assert not (failed / "passes").exists() and not (failed / "profile-passes").exists()

# It goes with a worktree that Git removes, also when a test made a directory read-only. What a link names stays as it was.
outside = home / "outside"
outside.mkdir(0o500)
main = fill(home / "main")
(main / ".gitignore").write_text("/build/\n__pycache__/\n")
git = ["git", "-C", str(main), "-c", "user.name=t", "-c", "user.email=t@localhost"]
for words in (["init", "-q"], ["add", "."], ["commit", "-qm", "x"]):
    subprocess.run([*git, *words], check=True)
for name in ("one", "two"):
    subprocess.run([*git, "worktree", "add", "-q", "--detach", str(home / name)], check=True)
    for test in ("breaks", "closes"):
        assert left(home / name, test)[0].parent == home / name / "build/e2e"
    subprocess.run([*git, "worktree", "remove", str(home / name)], check=True)
    assert not (home / name).exists() and not runs(tmp)
assert outside.stat().st_mode & 0o777 == 0o500

# It moves when the last process has left it.
lingered, _ = left(ours, "lingers")
assert lingered.parent == mine

# A signal ends the tests of a run and not what follows them.
stopped = subprocess.Popen([*script(ours), "holds"], start_new_session=True, **quiet)
until(lambda: (tmp / "holding").exists())
name, = {p.name for p in runs(tmp)}
os.killpg(stopped.pid, signal.SIGTERM)
assert stopped.wait(20) and (mine / name / "holds.out").exists() and not runs(tmp)
(tmp / "holding").unlink()

# One that only the run's shell gets makes it fail, also when its tests pass.
waiting = home / "waiting"
waiting.write_text('#!/bin/sh\ntouch "$TMPDIR/holding"\nuntil [ -e "$TMPDIR/go" ]; do sleep .1; done\n')
waiting.chmod(0o755)
stopped = subprocess.Popen([*script(ours)[:2], str(waiting), "passes"], **quiet)
try:
    until(lambda: (tmp / "holding").exists())
    stopped.terminate()
finally:
    (tmp / "go").touch()
assert stopped.wait(20) and not runs(tmp)
(tmp / "holding").unlink()

# A build/e2e that is a link, or taken, gets nothing and loses nothing.
away, bare = fill(home / "away"), home / "bare"
bare.mkdir()
(away / "build").symlink_to(bare)
unmoved, _ = left(away, "breaks")
assert unmoved.parent == tmp and not any(bare.iterdir())
shutil.rmtree(unmoved)
(away / "build").unlink()
for at in ("build", "build/e2e"):
    target = home / at.replace("/", "-")
    (target / "e2e").mkdir(parents=True)
    theirs_too = [target / inner / f"regent-e2e.{i:02}" for inner in ("", "e2e") for i in range(12)]
    for run in theirs_too:
        run.mkdir()
        (run / ".run").write_text(f"{away / 'tests'}\n")
    (away / at).parent.mkdir(exist_ok=True)
    (away / at).symlink_to(target)
    before = runs(target, target / "e2e")
    unmoved, _ = left(away, "breaks")
    assert unmoved.parent == tmp and runs(target, target / "e2e") == before
    shutil.rmtree(unmoved)
    (away / at).unlink()


def end(run, **more):
    return subprocess.Popen(["python3", str(ours / "tests/runs.py"), "end", str(run)], env=dict(env, **more),
                            stderr=subprocess.PIPE, text=True)


def ended(name, mode=0o500):
    run = tmp / name
    (run / "shut").mkdir(parents=True)
    (run / ".run").write_text(f"{ours / 'tests'}\n")
    (run / "shut").chmod(mode)
    return run


taken = ended("regent-e2e.taken")
(mine / taken.name).mkdir()
assert f"kept {taken}, " in end(taken).communicate(timeout=20)[1] and not any((mine / taken.name).iterdir())
shutil.rmtree(taken)
(mine / taken.name).rmdir()

# While another process is there, or nobody can say who is, nothing in it changes. A signal while lsof hangs leaves no lsof behind.
busy, bound, blind = ended("regent-e2e.busy"), ended("regent-e2e.bound"), ended("regent-e2e.blind", 0)
visitor = subprocess.Popen(["sleep", "60"], cwd=busy)
slow = home / "slow"
slow.mkdir()
(slow / "lsof").write_text(f"#!/bin/sh\necho $$ > '{home}/slow.pid'\nexec sleep 300\n")
(slow / "lsof").chmod(0o755)
try:
    ends = {busy: end(busy), blind: end(blind), bound: end(bound, PATH=f"{slow}:{env['PATH']}")}
    until(lambda: (home / "slow.pid").exists() and (home / "slow.pid").read_text())
    ends[bound].terminate()
    for run, ending in ends.items():
        assert f"kept {run}, " in ending.communicate(timeout=20)[1]
        assert (run / "shut").stat().st_mode & 0o777 == (0 if run == blind else 0o500)
finally:
    visitor.kill()
    visitor.wait()
until(lambda: gone((home / "slow.pid").read_text().strip()))
(blind / "shut").chmod(0o700)
for run in (busy, bound, blind):
    shutil.rmtree(run)

# A run that starts as another one ends leaves that to put itself away, and to say where.
paused = ours / "tests/bin/python3"
paused.parent.mkdir()
paused.write_text(f"""#!/bin/sh
[ "$2" != end ] || {{ touch "$TMPDIR/ending"; until [ -e "$TMPDIR/end" ]; do sleep .1; done; }}
exec '{shutil.which("python3")}' "$@"
""")
paused.chmod(0o755)
ending = subprocess.Popen([*script(ours), "breaks"], env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
try:
    until(lambda: (tmp / "ending").exists())
    held, = runs(tmp)
    left(ours, "passes", code=0)
    assert held.exists()
finally:
    (tmp / "end").touch()
assert f"kept {mine / held.name}, " in ending.communicate(timeout=20)[0] and (mine / held.name).exists()
paused.unlink()

# These are older than the newest ten, and yet not this checkout's to remove, or in use.
foreign, _ = left(theirs, "breaks")
assert foreign.parent == theirs / "build/e2e"
unmarked = tmp / "regent-e2e.before"
(unmarked / "breaks").mkdir(parents=True)
earlier = tmp / "regent-e2e.earlier"
earlier.mkdir()
(earlier / ".checkout").write_text(f"{ours / 'tests'}\n")
abroad = tmp / "regent-e2e.abroad"
shutil.copytree(foreign, abroad)
elsewhere = home / "elsewhere"
shutil.copytree(failed, elsewhere)
link = tmp / "regent-e2e.linked"
link.symlink_to(elsewhere)
borrowed = tmp / "regent-e2e.borrowed"
borrowed.mkdir()
(borrowed / ".run").symlink_to(elsewhere / ".run")
visited, _ = left(ours, "breaks")
visitors = [subprocess.Popen(["sleep", "300"], cwd=path) for path in (visited / "breaks", borrowed)]
# Nobody can say who is in here.
closed, _ = left(ours, "breaks")
(closed / "breaks").chmod(0)
# This run is between two tests: the first has ended, and only the run itself still has its directory in use.
stopping = home / "stopping"
stopping.write_text('#!/bin/sh\ntouch "$TMPDIR/holding"\n'
                    'n=1200; until [ -e "$TMPDIR/release" ] || [ $n = 0 ]; do n=$((n - 1)); sleep .1; done\n')
stopping.chmod(0o755)
before = runs()
running = subprocess.Popen([*script(ours)[:2], str(stopping), "passes"], **quiet)
try:
    until(lambda: (tmp / "holding").exists())
    live, = runs() - before
    (tmp / "holding").unlink()
    # A run that was killed goes on in its tests, and is over when they are.
    before = runs()
    orphaned = subprocess.Popen([*script(ours), "holds"], **quiet)
    until(lambda: (tmp / "holding").exists())
    killed, = runs() - before
    orphaned.kill()
    orphaned.wait()

    # When lsof fails or hangs, nothing moves or goes, and the run goes on.
    broken = home / "broken"
    broken.mkdir()
    lsof = broken / "lsof"
    path = f"{broken}:{env['PATH']}"
    many = [left(ours, "breaks")[0] for _ in range(10)]
    before = runs()
    assert {foreign, abroad, earlier, unmarked, link, borrowed, closed, visited, live, killed, *many} == before
    for does in ("echo 1; exit 1", f"echo $$ >> '{home}/hung'; sleep 300 & echo $! >> '{home}/hung'; wait"):
        lsof.write_text(f"#!/bin/sh\n{does}\n")
        lsof.chmod(0o755)
        began = time.monotonic()
        unmoved, _ = left(ours, "breaks", PATH=path)
        assert time.monotonic() - began < 30 and unmoved.parent == tmp and runs() == {*before, unmoved}, does
        before.add(unmoved)
        many.append(mine / unmoved.name)
    for pid in (home / "hung").read_text().split():
        until(lambda: gone(pid))
    assert shutil.which("lsof"), "e2e.sh keeps and removes runs only where there is an lsof"
    # The next run puts those two in the checkout, and removes what is too old.
    last, _ = left(ours, "breaks")
    assert runs() == {foreign, abroad, earlier, unmarked, link, borrowed, closed, visited, live, killed, *many[3:], last}
finally:
    (tmp / "release").touch()
    (closed / "breaks").chmod(0o700)
    for visitor in visitors:
        visitor.kill()
        visitor.wait()
    assert running.wait(20) == 0

# Once nobody is there, the next run removes them. What was never ours is as it was.
until(lambda: "released" in (killed / "holds.out").read_text())
until(lambda: left(ours, "passes", code=0) and not {closed, visited, live, killed} & runs())
assert runs() == {foreign, abroad, earlier, unmarked, link, borrowed, *many[4:], last}
assert (elsewhere / "breaks/log").exists() and (foreign / "breaks/log").exists() and (unmarked / "breaks").exists()
