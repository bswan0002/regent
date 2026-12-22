"""macOS: python3 bench/performance.py /absolute/path/to/installed/regent
Add --node for the standalone Node CLI. Run one at a time. Uses a temporary project, fake pi and private Daemon.
Footprint is macOS physical footprint, RSS is resident size. Commit counts
are observed data_version changes (a lower bound when commits coalesce).
"""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import resource
import select
import socket
import sqlite3
import statistics
import struct
import subprocess as sp
import sys
import tempfile
import termios
import time

root = Path(sys.argv[1]).resolve()
node = sp.check_output(["node", "-p", "process.execPath"], text=True).strip()
cli = [str(root / json.loads((root / "package.json").read_text())["bin"]["regent"])]
standalone = "--node" in sys.argv[2:]
if standalone:
    cli = [node, root / "bin/regent.js"]
results = {}


def report(**metrics):
    results.update({k: round(v, 2) for k, v in metrics.items()})
    print(metrics, file=sys.stderr, flush=True)


def alive(p):
    if p.poll() is not None:
        raise RuntimeError(f"{p.args} exited {p.returncode}")


def ps(pid, field):
    return sp.check_output(["ps", "-o", field + "=", "-p", str(pid)], text=True).strip()


def cpu(pid):
    minutes, seconds = ps(pid, "time").split(":")
    return 60 * int(minutes) + float(seconds)


def footprint(pid):
    out = sp.check_output(["footprint", "-p", str(pid)], text=True)
    return float(re.search(r"Footprint: ([\d.]+) MB", out)[1])


@contextlib.contextmanager
def child(args, **kwargs):
    with sp.Popen(args, **kwargs) as p:
        try:
            yield p
            alive(p)
        finally:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(4)
                except sp.TimeoutExpired:
                    p.kill()


@contextlib.contextmanager
def terminal(*args):
    master, slave = pty.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
        with child(cli + list(args), stdin=slave, stdout=slave, stderr=slave) as p:
            yield p, master
    finally:
        os.close(master)
        os.close(slave)


def tui():
    start = time.monotonic()
    with terminal("tui") as (p, fd):
        buf = b""
        first = None
        while time.monotonic() - start < 15:
            alive(p)
            if select.select([fd], [], [], .05)[0]:
                buf += os.read(fd, 65536)
                if b"\x1b[?u" in buf:
                    os.write(fd, b"\x1b[?0u")
                    buf = buf.replace(b"\x1b[?u", b"")
                if first is None and b"commands" in buf:
                    first = time.monotonic() - start
            if first and time.monotonic() - start > 3:
                break
        if not first:
            raise RuntimeError(buf[-500:])
        before = cpu(p.pid)
        time.sleep(11)
        report(frame_ms=first * 1000, tui_idle_pct=(cpu(p.pid)-before)*100/11,
               tui_MB=footprint(p.pid))


def adapter():
    with child([node, root / "src/adapters/codex/main.js"], stdin=sp.PIPE,
               stdout=sp.PIPE, text=True, env=dict(os.environ, REGENT_TOKEN="x",
               REGENT_SOCKET=str(Path.cwd() / "daemon.sock"),
               REGENT_THREAD="00000000-0000-4000-8000-000000000000")) as p:
        for i, method, params in [
            (1, "initialize", dict(protocolVersion="2025-06-18", capabilities={},
                                   clientInfo=dict(name="bench", version="1"))),
            (None, "notifications/initialized", {}),
            (2, "tools/list", {}),
        ]:
            msg = dict(jsonrpc="2.0", method=method, params=params)
            if i:
                msg["id"] = i
            print(json.dumps(msg), file=p.stdin, flush=True)
            if i:
                if not select.select([p.stdout], [], [], 10)[0]:
                    raise TimeoutError(method)
                result = json.loads(p.stdout.readline())["result"]
        if not result["tools"]:
            raise RuntimeError("no tools")
        time.sleep(4)
        report(codex_MB=footprint(p.pid))


def run(*args):
    return sp.check_output(cli + list(args), stdin=sp.DEVNULL, timeout=30)


def daemon():
    return json.loads(Path("daemon.json").read_text())["pid"]


def package():
    hook = Path("count.mjs")
    hook.write_text("""
import { registerHooks } from "node:module";
let files = 0;
registerHooks({load(url, context, next) {
  if (url.startsWith("file:")) files++;
  return next(url, context);
}});
process.on("exit", () => console.error(files));
""")
    probe = sp.run([node, "--import", hook.resolve(), root / "bin/regent.js", "--version"],
                   check=True, capture_output=True)
    def size(path):
        return sum(p.stat().st_size for p in path.rglob("*") if p.is_file() and not p.is_symlink())
    report(files=int(probe.stderr.strip().splitlines()[-1]), install_MB=size(root)/1e6,
           sdk_binary_MB=size(root/"node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64")/1e6)


def warm(expected):
    """A list over the command socket without the client process startup."""
    build = json.loads(Path("daemon.json").read_text())["build"]
    request = b"\0".join([os.fsencode(os.getcwd()), b"2", b"list", b"--json",
                          b"HOME", os.fsencode(os.environ["HOME"])])
    samples = []
    for _ in range(22):
        started = time.perf_counter()
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(10)
            conn.connect(str(Path.cwd() / "daemon.sock"))
            conn.sendall(f"run/1 {build} list\n".encode())
            with conn.makefile("rb") as stream:
                if stream.read(1) != b"R":
                    raise RuntimeError("command worker refused the benchmark")
                conn.sendall(request.hex().encode() + b"\n")
                output = b""
                while True:
                    kind, size = struct.unpack(">cI", stream.read(5))
                    if kind == b"X" and size == 0:
                        break
                    if kind != b"O":
                        raise RuntimeError((kind, size))
                    output += stream.read(size)
                if output != expected:
                    raise RuntimeError("warm output changed")
        samples.append((time.perf_counter()-started)*1000)
    report(warm_ms=statistics.median(samples[2:]))


def measure():
    package()
    expected = run("list", "--json")
    pid = daemon()
    wall, usage = [], []
    for i in range(12):
        if i == 2:
            daemon_start = cpu(pid)
        start = time.perf_counter()
        before = resource.getrusage(resource.RUSAGE_CHILDREN)
        out = run("list", "--json")
        wall.append((time.perf_counter()-start)*1000)
        after = resource.getrusage(resource.RUSAGE_CHILDREN)
        usage.append((after.ru_utime+after.ru_stime-before.ru_utime-before.ru_stime)*1000)
        if out != expected:
            raise RuntimeError("list output changed")
    report(daemon_list_cpu_ms=(cpu(pid) - daemon_start)*100)
    if not standalone and (root / "bin/regent.js.pl").exists():
        # The first warm-Daemon invocation also starts the lazy command worker.
        report(worker_start_list_ms=wall[0])
        warm(expected)
        report(warm_MB=footprint(pid))
        # Allow 30 s for a worker with no clients to retire.
        time.sleep(30)
    time.sleep(4)
    report(list_ms=statistics.median(wall[2:]), list_cpu_ms=statistics.median(usage[2:]),
           idle_MB=footprint(pid))
    tui()
    adapter()
    for i in range(40):
        run("create", "--project", "bench", "--harness", "pi", "--name", f"t{i}", "--json")
    with open("watch", "wb") as log, child(cli+["list", "--watch", "--json"], stdout=log) as sub:
        for i in range(23):
            if i == 3:
                alive(sub)
                size = log.tell()
                before = cpu(pid)
            run("rename", "t1", "t1x")
            run("rename", "t1x", "t1")
        time.sleep(.5)
        if log.tell() <= size:
            raise RuntimeError("subscriber stalled")
        report(event_cpu_ms=(cpu(pid)-before)*25, loaded_MiB=int(ps(pid,"rss"))/1024)
    with terminal("attach", "t0", "--here") as (a, _), terminal("attach", "t1", "--here") as (b, _):
        time.sleep(6)
        with contextlib.closing(sqlite3.connect("file:regent.sqlite?mode=ro", uri=True)) as db:
            def version():
                return db.execute("pragma data_version").fetchone()[0]
            last, count = version(), 0
            end = time.monotonic()+24
            while time.monotonic() < end:
                current = version()
                count += current != last
                last = current
                time.sleep(.003)
            if db.execute("select count(*) from effect_outbox where effect_type='attach.watch' and status in ('pending','running')").fetchone()[0] < 2:
                raise RuntimeError("missing watches")
            report(commits_24s=count, wrapper_MB=footprint(a.pid))
    # Losing the terminal and wrapper must not leave a Thread attached.
    with contextlib.closing(sqlite3.connect("file:regent.sqlite?mode=ro", uri=True)) as db:
        end = time.monotonic() + 12
        while db.execute("select count(*) from attachments").fetchone()[0]:
            if time.monotonic() > end:
                raise RuntimeError("lost wrappers still attached")
            time.sleep(.1)
        report(detached=2)
    if daemon() != pid or ps(pid, "state").startswith("Z"):
        raise RuntimeError("Daemon died or restarted")


fake = Path(__file__).resolve().parent / "rex-hooks/fake-pi.ts"
with tempfile.TemporaryDirectory(dir="/private/tmp") as tmp:
    os.chdir(tmp)
    for key in list(os.environ):
        if key.startswith(("REGENT_", "REX_")):
            del os.environ[key]
    os.environ.update(REGENT_STATE_DIR=tmp, REGENT_CONFIG_DIR=tmp,
                      REGENT_TEST_RUNNER_PID=str(os.getpid()), TERM="xterm-256color",
                      PATH=tmp+":"+os.environ["PATH"], FAKE_PI_LOG=tmp+"/pi.log", SHELL="/usr/bin/true")
    Path("pi").symlink_to(fake)
    Path("projects").mkdir()
    Path("projects/bench.toml").write_text(f'root = "{tmp}"\n')
    sp.run(["git", "init", "-q"], check=True)
    if sys.argv[2:] == ["--package-only"]:
        package()
        sys.exit()
    try:
        measure()
    finally:
        run("daemon", "stop")
    print(json.dumps(results, indent=2))
