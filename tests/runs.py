"""Where the directory of an e2e.sh run goes. A run that fails or is killed leaves it behind.
    runs.py start RUN    marks RUN as this checkout's, and puts away what its earlier runs left
    runs.py end RUN      keeps RUN, which failed, and prints where

A run works in $TMPDIR, as a socket's path has a limit and a checkout's may be long. What is kept moves to
build/e2e, so that it goes when the checkout does. The newest 10 stay, the one that starts included.
Nothing moves or goes while a process has a file or its working directory there, or when lsof cannot tell."""
import contextlib
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import time

checkout = Path(__file__).resolve().parent
kept = checkout.parent / "build/e2e"
owner = os.fsencode(checkout) + b"\n"
deadline = time.monotonic() + 10  # For all of it, so that no lsof holds up a run.


def marked(place):
    """The runs of this checkout in a directory, each with its time. No link counts, nor what another user owns."""
    for run in place.glob("regent-e2e.*"):
        with contextlib.suppress(OSError):
            mark = run / ".checkout"
            folder, file = run.lstat(), mark.lstat()
            if (stat.S_ISDIR(folder.st_mode) and stat.S_ISREG(file.st_mode)
                    and folder.st_uid == file.st_uid == os.geteuid() and mark.read_bytes() == owner):
                yield file.st_mtime_ns, run


def unused(run):
    """Whether lsof sees this process alone, which opens the mark, and has nothing else to say.
    With +w it warns of a place that it cannot read. Its status is 1 when any file there is not open."""
    left = deadline - time.monotonic()
    if left <= 0:
        return False
    with open(run / ".checkout"):
        # In a group of its own, as a child that outlives lsof would hold the pipe open.
        look = subprocess.Popen(["lsof", "-t", "+w", "+D", run], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            return look.communicate(timeout=left)[0].split() == [b"%d" % os.getpid()]
        except subprocess.TimeoutExpired:
            os.killpg(look.pid, signal.SIGKILL)
            return False


def unlock(run):
    """A directory that a test closed would stop the removal of the run, and of the whole worktree."""
    for path, folders, _ in os.walk(run):
        for folder in (os.path.join(path, name) for name in folders):
            with contextlib.suppress(OSError):
                mode = os.lstat(folder).st_mode
                if stat.S_ISDIR(mode) and mode & 0o700 != 0o700:
                    os.chmod(folder, stat.S_IMODE(mode) | 0o700)


def keep(run):
    # One level at a time, as a checkout that was removed must not come back.
    for folder in (kept.parent, kept):
        folder.mkdir(exist_ok=True)
    return run.rename(kept / run.name)


def start(run):
    (run / ".checkout").write_bytes(owner)
    runs = sorted([*marked(kept), *marked(run.parent)], reverse=True)
    for place, (_, old) in enumerate(runs):
        if old == run or place < 10 and old.parent == kept:
            continue
        # Another run of this checkout may do the same now.
        with contextlib.suppress(OSError):
            if unused(old):
                unlock(old)
                if place < 10:
                    keep(old)
                else:
                    shutil.rmtree(old)


def end(run):
    with contextlib.suppress(OSError):
        unlock(run)
        # A daemon may still be on its way out.
        while time.monotonic() < deadline:
            if unused(run):
                return print(keep(run))
            time.sleep(.2)
    print(run)


if __name__ == "__main__":
    {"start": start, "end": end}[sys.argv[1]](Path(sys.argv[2]))
