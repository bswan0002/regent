"""python3 bench/bun-aot/run.py <out.json> <name>=<installed package root> ...
macOS only. `<name>=bun:<root>` runs a Node package's JavaScript on $BUN. README.md has the method."""
import contextlib, ctypes, fcntl, json, os, pty, select, shutil, struct, subprocess as sp
import sys, tempfile, termios, threading, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
NODE = sp.check_output(["node", "-p", "process.execPath"], text=True).strip()
THREADS = 40
ROUNDS = int(os.environ.get("ROUNDS", "5"))
CLI_RUNS = int(os.environ.get("CLI_RUNS", "6"))
LOAD_SECONDS = os.environ.get("LOAD_SECONDS", "2")

lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]
base = Timebase(); lib.mach_timebase_info(ctypes.byref(base))
class Rusage(ctypes.Structure):
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(n, ctypes.c_uint64) for n in (
        "user", "system", "pkg_wkups", "int_wkups", "pageins", "wired", "resident",
        "footprint", "start", "exit")]

def usage(pid):
    """CPU ms and physical footprint MB, from the kernel (`footprint`'s own source)."""
    info = Rusage()
    if lib.proc_pid_rusage(pid, 0, ctypes.byref(info)):
        raise RuntimeError(f"no rusage for {pid}")
    ms = (info.user + info.system) * base.numer / base.denom / 1e6
    return ms, info.footprint / 1e6

def wakeups(pid):
    info = Rusage()
    lib.proc_pid_rusage(pid, 0, ctypes.byref(info))
    return info.int_wkups + info.pkg_wkups


class Variant:
    def __init__(self, spec):
        self.name, root = spec.split("=", 1)
        plain_bun = root.startswith("bun:")
        self.root = Path(root.removeprefix("bun:")).resolve()
        native = self.root / "bin/regent"
        self.runtime = os.environ["BUN"] if plain_bun else str(native) if native.exists() else NODE
        self.compiled = self.runtime == str(native)
        self.cli = [str(native)] if self.compiled else [self.runtime, str(self.root / "bin/regent.js")]
        flags = ["--max-semi-space-size=1"] if self.runtime == NODE else []
        self.daemon_argv = [self.runtime, *flags, str(self.root / "src/daemon/main.js")]
        self.dir = Path(tempfile.mkdtemp(prefix="rgb-", dir="/private/tmp"))
        env = {k: v for k, v in os.environ.items() if not k.startswith(("REGENT_", "REX_", "CLAUDE"))}
        env.update(REGENT_STATE_DIR=str(self.dir), REGENT_CONFIG_DIR=str(self.dir),
                   REGENT_TEST_RUNNER_PID=str(os.getpid()), TERM="xterm-256color", SHELL="/usr/bin/true",
                   XDG_CACHE_HOME=str(self.dir / "cache"), FAKE_PI_LOG=str(self.dir / "pi.log"),
                   PATH=f"{self.dir}:{env['PATH']}")
        if plain_bun:
            env.update(BUN_OPTIONS=f"--preload={HERE.parent.parent}/scripts/bun/sqlitePreload.ts",
                       REGENT_SQLITE_LIB=os.environ["REGENT_SQLITE_LIB"])
        self.env = env
        (self.dir / "pi").symlink_to(HERE.parent / "rex-hooks/fake-pi.ts")
        (self.dir / "projects").mkdir()
        (self.dir / "projects/bench.toml").write_text(f'root = "{self.dir}"\n')
        sp.run(["git", "init", "-q"], cwd=self.dir, check=True)

    def run(self, *args):
        """Wall and CPU ms of one CLI process."""
        start = time.perf_counter()
        p = sp.Popen(self.cli + list(args), cwd=self.dir, env=self.env, stdin=sp.DEVNULL,
                     stdout=sp.PIPE, stderr=sp.PIPE)
        out = p.stdout.read(); err = p.stderr.read()
        _, status, ru = os.wait4(p.pid, 0)
        wall = (time.perf_counter() - start) * 1000
        p.returncode = os.waitstatus_to_exitcode(status)
        if p.returncode:
            raise RuntimeError(f"{self.name} {args}: {p.returncode} {err[-800:]}")
        return out, wall, (ru.ru_utime + ru.ru_stime) * 1000, ru.ru_maxrss / 1e6

    def pid(self):
        return json.loads((self.dir / "daemon.json").read_text())["pid"]

    def stop(self):
        self.run("daemon", "stop")

    def seed(self):
        for i in range(THREADS):
            self.run("create", "--project", "bench", "--harness", "pi", "--name", f"t{i}", "--json")

    def remove(self):
        with contextlib.suppress(Exception): self.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    @contextlib.contextmanager
    def terminal(self, *args):
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
        p = sp.Popen(self.cli + list(args), cwd=self.dir, env=self.env, stdin=slave, stdout=slave, stderr=slave)
        try:
            yield p, master
        finally:
            p.terminate()
            try: p.wait(5)
            except sp.TimeoutExpired: p.kill(); p.wait()
            os.close(master); os.close(slave)


def cli(v, record):
    for name, args in [("version", ["--version"]), ("list", ["list", "--json"]), ("show", ["show", "t1", "--json"])]:
        for _ in range(CLI_RUNS):
            _, wall, cpu, rss = v.run(*args)
            record(f"cli_{name}_ms", wall); record(f"cli_{name}_cpu_ms", cpu)
        record(f"cli_{name}_maxrss_MB", rss)
    for i in range(CLI_RUNS):
        _, wall, cpu, _ = v.run("rename", "t1" if i % 2 == 0 else "t1x", "t1x" if i % 2 == 0 else "t1")
        record("cli_rename_ms", wall); record("cli_rename_cpu_ms", cpu)


def ready(v, record):
    """The Daemon's own start, to its first `daemon.json`-backed connection, polled each ms."""
    import socket
    path = str(v.dir / "daemon.sock")
    with open(v.dir / "daemon.log", "ab") as log:
        start = time.perf_counter()
        p = sp.Popen(v.daemon_argv, cwd="/", env=v.env, stdin=sp.DEVNULL, stdout=log, stderr=log,
                     start_new_session=True)
    # Reaped as it exits: `daemon stop` waits for the pid to go, and a zombie keeps it.
    reaper = threading.Thread(target=p.wait, daemon=True); reaper.start()
    while True:
        with contextlib.closing(socket.socket(socket.AF_UNIX)) as c:
            try: c.connect(path); break
            except OSError: pass
        if p.poll() is not None or time.perf_counter() - start > 20:
            raise RuntimeError(f"{v.name}: the Daemon did not start")
        time.sleep(.001)
    record("daemon_ready_ms", (time.perf_counter() - start) * 1000)
    record("daemon_ready_cpu_ms", usage(p.pid)[0])
    time.sleep(2)
    record("daemon_idle_MB", usage(p.pid)[1])
    v.stop(); reaper.join(10)
    _, wall, _, _ = v.run("daemon", "status")
    record("cli_cold_start_ms", wall)


def steady(v, record):
    pid = v.pid()
    cpu0, _ = usage(pid)
    load = json.loads(sp.check_output([NODE, HERE / "load.ts", v.dir / "daemon.sock", LOAD_SECONDS],
                                      env=v.env, text=True, timeout=60))
    if load["threads"] != THREADS: raise RuntimeError("seed lost")
    cpu1, footprint = usage(pid)
    calls = load["list"]["calls"] + load["rename"]["calls"]
    record("daemon_read_per_s", load["list"]["per_s"]); record("daemon_read_p50_ms", load["list"]["p50"])
    record("daemon_read_p99_ms", load["list"]["p99"]); record("daemon_write_per_s", load["rename"]["per_s"])
    record("daemon_write_p50_ms", load["rename"]["p50"]); record("daemon_write_p99_ms", load["rename"]["p99"])
    record("daemon_loaded_MB", footprint)
    time.sleep(1)
    before = usage(pid)[0]; time.sleep(3)
    record("daemon_idle_cpu_pct", (usage(pid)[0] - before) / 30)


def tui(v, record):
    start = time.monotonic()
    with v.terminal("tui") as (p, fd):
        seen = b""; first = None
        while time.monotonic() - start < 15:
            if p.poll() is not None: raise RuntimeError(f"{v.name} tui: {seen[-800:]}")
            if select.select([fd], [], [], .005)[0]:
                seen += os.read(fd, 65536)
                if b"\x1b[?u" in seen:
                    os.write(fd, b"\x1b[?0u"); seen = seen.replace(b"\x1b[?u", b"")
                if first is None and b"commands" in seen: first = time.monotonic() - start
            if first and time.monotonic() - start > first + 1.5: break
        if not first: raise RuntimeError(f"{v.name} tui drew nothing: {seen[-800:]}")
        cpu, footprint = usage(p.pid)
        record("tui_first_frame_ms", first * 1000); record("tui_cpu_ms", cpu); record("tui_MB", footprint)
        # Slower than any variant renders, so none merges moves into fewer renders. The bytes drawn
        # show that each did the same work.
        drawn = 0
        for i in range(60):
            os.write(fd, b"j" if i % 40 < 20 else b"k")
            while select.select([fd], [], [], .05)[0]: drawn += len(os.read(fd, 65536))
        record("tui_60_keys_drawn_KB", drawn / 1000)
        record("tui_60_keys_cpu_ms", usage(p.pid)[0] - cpu)


def adapter(v, record):
    env = dict(v.env, REGENT_TOKEN="x", REGENT_SOCKET=str(v.dir / "daemon.sock"),
               REGENT_THREAD="00000000-0000-4000-8000-000000000000")
    start = time.perf_counter()
    p = sp.Popen([v.runtime, str(v.root / "src/adapters/codex/main.js")], env=env, text=True,
                 stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL)
    try:
        for i, method, params in [(1, "initialize", dict(protocolVersion="2025-06-18", capabilities={},
                                   clientInfo=dict(name="bench", version="1"))),
                                  (None, "notifications/initialized", {}), (2, "tools/list", {})]:
            msg = dict(jsonrpc="2.0", method=method, params=params, **({"id": i} if i else {}))
            print(json.dumps(msg), file=p.stdin, flush=True)
            if i:
                if not select.select([p.stdout], [], [], 10)[0]: raise TimeoutError(method)
                result = json.loads(p.stdout.readline())["result"]
        if not result["tools"]: raise RuntimeError("no tools")
        record("adapter_ready_ms", (time.perf_counter() - start) * 1000)
        time.sleep(1)
        record("adapter_MB", usage(p.pid)[1])
    finally:
        p.terminate()
        try: p.wait(5)
        except sp.TimeoutExpired: p.kill(); p.wait()


def main():
    out, specs = Path(sys.argv[1]), sys.argv[2:]
    variants = [Variant(spec) for spec in specs]
    result = {"load": [os.getloadavg()], "variants": {}, "threads": THREADS, "rounds": ROUNDS}
    started = time.time()
    try:
        for v in variants:
            samples = result["variants"][v.name] = {}
            size = sum(p.stat().st_size for p in v.root.rglob("*") if p.is_file() and not p.is_symlink())
            samples["install_MB"] = [size / 1e6]
            # The first Daemon migrates its database, and `create` wants a shell, so neither is measured.
            v.seed()
        for r in range(ROUNDS):
            for v in variants[r % len(variants):] + variants[:r % len(variants)]:
                sink = lambda k, x: result["variants"][v.name].setdefault(k, []).append(x)
                v.stop(); ready(v, sink); cli(v, sink); steady(v, sink); tui(v, sink); adapter(v, sink)
            result["load"].append(os.getloadavg())
            print(f"round {r + 1}/{ROUNDS} {time.time() - started:.0f}s load {os.getloadavg()[0]:.1f}", file=sys.stderr, flush=True)
    finally:
        for v in variants: v.remove()
    out.write_text(json.dumps(result))

if __name__ == "__main__":
    main()
