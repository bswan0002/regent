"""Where the directory of an e2e.sh run goes. A run that fails or is killed leaves it behind.
    runs.py start RUN    marks RUN as this checkout's, and puts away what its earlier runs left
    runs.py end RUN      keeps RUN, which failed, and says where. Only the shell that starts this may still hold it

A run works in $TMPDIR, as a socket's path has a limit and a checkout's may be long. What is kept moves to
build/e2e, so that it goes when the checkout does. The newest 10 stay, the one that starts included.
Nothing moves or goes while a process has a file or its working directory there, or when lsof cannot tell.
A run holds its mark, the file .run, open for that."""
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
build = checkout.parent / "build"
kept = build / "e2e"
owner = os.fsencode(checkout) + b"\n"
deadline = time.monotonic() + 10  # For all of it, so that no lsof holds up a run.


def linked():
    """Then what is there is not the checkout's own, and would not go with it."""
    return build.is_symlink() or kept.is_symlink()


def marked(place):
    """The runs of this checkout in a directory, each with its time. No link counts, nor what another user owns."""
    if place == kept and linked():
        return
    for run in place.glob("regent-e2e.*"):
        with contextlib.suppress(OSError):
            mark = run / ".run"
            folder, file = run.lstat(), mark.lstat()
            if (stat.S_ISDIR(folder.st_mode) and stat.S_ISREG(file.st_mode)
                    and folder.st_uid == file.st_uid == os.geteuid() and mark.read_bytes() == owner):
                yield file.st_mtime_ns, run


def users(run):
    """The pids that lsof sees there, without this process, or None when it cannot tell.
    This process opens the mark, so lsof must name it. With +w it warns of a place that it cannot read, and then
    the answer has "?" too. Its status says nothing, as it is 1 when any file there is not open."""
    left = deadline - time.monotonic()
    if left <= 0:
        return None
    with open(run / ".run"):
        # In a group of its own, as a child that outlives lsof would hold the pipe open.
        look = subprocess.Popen(["lsof", "-t", "+w", "+D", run], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            lines = look.communicate(timeout=left)[0].splitlines()
        except subprocess.TimeoutExpired:
            os.killpg(look.pid, signal.SIGKILL)
            return None
    seen = {int(line) if line.isdigit() else "?" for line in lines}
    return seen - {os.getpid()} if os.getpid() in seen else None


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
    for folder in (build, kept):
        folder.mkdir(exist_ok=True)
    place = kept / run.name
    if linked() or os.path.lexists(place):
        raise FileExistsError(place)
    return run.rename(place)


def start(run):
    (run / ".run").write_bytes(owner)
    runs = sorted([*marked(kept), *marked(run.parent)], reverse=True)
    for place, (_, old) in enumerate(runs):
        if old == run or place < 10 and old.parent == kept:
            continue
        # Another run of this checkout may do the same now.
        with contextlib.suppress(OSError):
            if users(old) == set():
                unlock(old)
                if place < 10:
                    keep(old)
                else:
                    shutil.rmtree(old)


def end(run):
    place = run
    with contextlib.suppress(OSError):
        # A daemon may still be on its way out.
        while time.monotonic() < deadline:
            others = users(run)
            if others is not None and others <= {os.getppid(), "?"}:
                unlock(run)
                if "?" not in others:
                    place = keep(run)
                    break
            time.sleep(.2)
    print(f"kept {place}, with the store NAME and the log NAME.out of each test that failed", file=sys.stderr)


if __name__ == "__main__":
    # This ends soon by itself, and a signal would leave an lsof behind, or a run half put away.
    for ignored in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(ignored, signal.SIG_IGN)
    {"start": start, "end": end}[sys.argv[1]](Path(sys.argv[2]))
