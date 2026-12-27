"""python3 bench/run.py OUT.json BLOOD_REGENT NODE_PACKAGE     (macOS)

The same commands on this Regent and on the Node one it replaces, taking turns. Build NODE_PACKAGE
with bench/reference.sh. Both run the reference's own stand-in for pi, so no model is called.

It refuses to start on a busy machine. Before each round it records how busy the machine is, and
waits while that is over the limit. After five minutes of waiting it gives up, and keeps the samples so far.
SMOKE=1 runs one small round on any machine, to check the benchmark: it prints no times.
ROUNDS=10, QUIET=10 (percent of all cores that other work may use) and FAN=20 are the defaults.

Each Regent gets a home, settings, store and PATH of its own under /private/tmp, and none of the
caller's environment. Every process is found from the daemon that this script started."""
import ctypes, json, os, platform, shutil, signal, statistics, subprocess as sp, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SMOKE = os.environ.get("SMOKE") == "1"
ROUNDS = 1 if SMOKE else int(os.environ.get("ROUNDS", "10"))
QUIET = float(os.environ.get("QUIET", "10"))
FAN = 4 if SMOKE else int(os.environ.get("FAN", "20"))
AGENTS = 4 if SMOKE else 40
REFERENCE = "83eeed60"
NODE = Path(sp.check_output(["node", "-p", "process.execPath"], text=True).strip())

lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
class Rusage(ctypes.Structure):
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(n, ctypes.c_uint64) for n in (
        "user", "system", "pkg_wkups", "int_wkups", "pageins", "wired", "resident", "footprint", "start", "exit")]
class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]
timebase = Timebase()
lib.mach_timebase_info(ctypes.byref(timebase))
def usage(pid):
    """None when it has gone. `start` tells a process from a later one with the same pid."""
    info = Rusage()
    return None if lib.proc_pid_rusage(int(pid), 0, ctypes.byref(info)) else info
def cpu_ms(pids):
    return sum(u.user + u.system for u in map(usage, pids) if u) * timebase.numer / timebase.denom / 1e6

def ticks():
    data, count = (ctypes.c_uint32 * 4)(), ctypes.c_uint32(4)
    if lib.host_statistics(host, 3, data, ctypes.byref(count)): raise RuntimeError("no host statistics")
    return list(data)
lib.mach_host_self.restype = ctypes.c_uint32
host = ctypes.c_uint32(lib.mach_host_self())
def machine(seconds=2):
    """How busy the machine is while the benchmark only waits, and what starting a process costs."""
    before = ticks(); time.sleep(seconds)
    user, system, idle, nice = ((b - a) % 2**32 for a, b in zip(before, ticks()))
    start = time.perf_counter()
    for _ in range(10): sp.run(["/usr/bin/true"], check=True)
    return dict(busy_percent=100 * (user + system + nice) / (user + system + nice + idle),
                spawn_true_ms=(time.perf_counter() - start) * 100, load=os.getloadavg()[0])

def power():
    """Where the power comes from, the charge, and macOS's low-power mode. Only reads them."""
    ask = lambda *a: sp.check_output(["/usr/bin/pmset", "-g", *a], text=True).splitlines()
    battery = ask("batt")
    return dict(source=battery[0].split("'")[1], battery=[l.split("\t")[1] for l in battery[1:] if "\t" in l],
                low_power_mode=next((l.split()[1] for l in ask() if l.split()[:1] == ["lowpowermode"]), "unknown"), thermal=ask("therm"))

class Variant:
    def __init__(self, name, cli, fake):
        self.name, self.cli, self.n, self.seen = name, cli, 0, {}
        d = self.dir = Path(tempfile.mkdtemp(prefix="rgb-", dir="/private/tmp"))
        for sub in ("bin", "home", "tmp", "config/projects", "project"): (d / sub).mkdir(parents=True)
        (d / "config/projects/bench.toml").write_text(f'root = "{d}/project"\n')
        # The stand-in leaves its pid, which stays its own through exec.
        (d / "bin/pi").write_text(f'#!/bin/sh\necho $$ >> "{d}/pi.pids"\nexec "{NODE}" "{fake}" "$@"\n')
        (d / "bin/pi").chmod(0o755)
        (d / "pi.pids").touch(); (d / "pi.log").touch()
        self.env = dict(
            HOME=f"{d}/home", TMPDIR=f"{d}/tmp", USER=os.environ.get("USER", "bench"), LANG="en_US.UTF-8", TERM="xterm-256color",
            PATH=f"{d}/bin:{NODE.parent}:/usr/bin:/bin:/usr/sbin:/sbin", SHELL="/usr/bin/true",
            XDG_CONFIG_HOME=f"{d}/home/config", XDG_STATE_HOME=f"{d}/home/state", XDG_CACHE_HOME=f"{d}/home/cache", XDG_DATA_HOME=f"{d}/home/data",
            CLAUDE_CONFIG_DIR=f"{d}/home/claude", CODEX_HOME=f"{d}/home/codex", PI_CODING_AGENT_DIR=f"{d}/home/pi",
            GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1", FAKE_PI_LOG=f"{d}/pi.log",
            REGENT_HOME=f"{d}/store", REGENT_STATE_DIR=f"{d}/store", REGENT_CONFIG_DIR=f"{d}/config",
            REGENT_DAEMON_IDLE_SECONDS="600")
        if name == "node": self.env["REGENT_TEST_RUNNER_PID"] = str(os.getpid())
        sp.run(["/usr/bin/git", "init", "-q"], cwd=d / "project", env=self.env, check=True)

    def run(self, *args):
        """One command: its output and the milliseconds until it exited."""
        start = time.perf_counter()
        with sp.Popen([*self.cli, *args], cwd=self.dir / "project", env=self.env, stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.STDOUT) as p:
            out = p.stdout.read().decode()
            _, status, ru = os.wait4(p.pid, 0)
            ms = (time.perf_counter() - start) * 1000
            p.returncode = os.waitstatus_to_exitcode(status)
        if p.returncode: raise RuntimeError(f"{self.name} {args}: {p.returncode} {out[-800:]}")
        self.cpu = (ru.ru_utime + ru.ru_stime) * 1000
        return out, ms
    def create(self, *tasks, **flags):
        extra = [w for k, v in flags.items() for w in (f"--{k}", v)]
        return json.loads(self.run("create", "--project", "bench", "--harness", "pi", "--isolation", "shared", "--json", *extra, *tasks)[0])

    def daemon(self): return json.loads(self.run("daemon", "status", "--json")[0])["pid"]
    def processes(self):
        """(Regent's own, the stand-ins), below the daemon. Remembers each for `close`."""
        children, found = {}, [self.pid]
        for line in sp.check_output(["/bin/ps", "-axo", "pid=,ppid="], text=True).splitlines():
            pid, parent = map(int, line.split()); children.setdefault(parent, []).append(pid)
        for pid in found: found += children.get(pid, [])
        fakes = {int(p) for p in (self.dir / "pi.pids").read_text().split()}
        for pid in found:
            if u := usage(pid): self.seen[pid] = u.start
        return [p for p in found if p not in fakes], [p for p in found if p in fakes]
    def memory(self):
        own, _ = self.processes()
        return len(own), sum(u.footprint for u in map(usage, own) if u) / 1e6

    def archive(self, created):
        """Back to only the idle Threads. Node also lists an archived one until its Reply is read."""
        names = [t["name"] for t in threads(created)]
        with ThreadPoolExecutor(4) as pool: list(pool.map(lambda name: self.run("archive", name), names))
        deadline = time.monotonic() + 30
        while True:  # a cancelled Request's Reply can come after its archive
            self.run("inbox")
            left = [t["name"] for t in threads(json.loads(self.run("list", "--json")[0]))]
            own, fakes = self.processes()
            if len(left) == AGENTS and not fakes and len(own) == 1: return
            if time.monotonic() > deadline: raise RuntimeError(f"{self.name}: after archiving {names}: Threads {left}, processes {own + fakes}")
            time.sleep(.1)

    def close(self):
        """Stops the daemon, and reports as an error whatever it left behind. It signals only what this
        run's own store recorded at the start: the daemon and the stand-ins. The rest, known from `ps`, it names."""
        if hasattr(self, "pid"): self.processes()
        try: self.run("daemon", "stop")
        finally:
            alive = lambda: [p for p, start in self.seen.items() if (u := usage(p)) and u.start == start and not u.exit]
            deadline = time.monotonic() + 10
            while alive() and time.monotonic() < deadline: time.sleep(.1)
            left = alive()
            recorded = {getattr(self, "pid", 0), *map(int, (self.dir / "pi.pids").read_text().split())}
            report = []
            for pid in left:
                command = sp.run(["/bin/ps", "-o", "args=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
                if pid in recorded and pid in alive(): os.kill(pid, signal.SIGKILL)
                report.append(f"  {pid} {'killed' if pid in recorded else 'STILL RUNNING'}: {command}")
            if not left: shutil.rmtree(self.dir)
        if left: raise RuntimeError("\n".join([f"{self.name}: `daemon stop` left processes. Logs: {self.dir}", *report]))

def find(value, key):
    """The first value under `key`, at any depth: the two print different JSON for a create."""
    if isinstance(value, dict):
        if value.get(key): return value[key]
        value = list(value.values())
    return next((x for v in value if (x := find(v, key))), None) if isinstance(value, list) else None
def threads(value):
    """Every Thread in either one's JSON: an object with an id and a name."""
    if isinstance(value, list): return [t for v in value for t in threads(v)]
    if not isinstance(value, dict): return []
    return [value] if "id" in value and "name" in value else [t for v in value.values() for t in threads(v)]
def handle(created):
    ref = find(created, "batch") or find(created, "batchId") or find(created, "request") or find(created, "requestId")
    return ref["id"] if isinstance(ref, dict) else ref

def until_prompted(v, size, what):
    deadline = time.monotonic() + 20
    while what not in (log := (v.dir / "pi.log").read_bytes()[size:]).decode(errors="ignore"):
        if time.monotonic() > deadline: raise RuntimeError(f"{v.name}: {what} not delivered: {log[-300:]}")
        time.sleep(.001)

def answer_one(v, r, put):
    name = f"one{r}"
    start = time.perf_counter()
    created = v.create("hello", name=name)
    out = v.run("wait", handle(created))[0]
    put("new_agent_to_answer_ms", (time.perf_counter() - start) * 1000)
    if "echo: " not in out: raise RuntimeError(f"{v.name}: {out}")
    time.sleep(.5)
    before = len((v.dir / "pi.pids").read_text().split())
    size = (v.dir / "pi.log").stat().st_size
    start = time.perf_counter()
    with sp.Popen([*v.cli, "send", name, f"again-{r}"], cwd=v.dir / "project", env=v.env, stdin=sp.DEVNULL, stdout=sp.DEVNULL) as p:
        until_prompted(v, size, f"again-{r}")
        put("warm_send_to_harness_ms", (time.perf_counter() - start) * 1000)
    if p.returncode: raise RuntimeError(f"{v.name}: send exited {p.returncode}")
    if len((v.dir / "pi.pids").read_text().split()) != before: raise RuntimeError(f"{v.name}: the harness was not warm")
    time.sleep(.2)
    v.archive(created)

def fan_out(v, r, put):
    start = time.perf_counter()
    created = v.create(*[f"job {i}" for i in range(FAN)])
    out = v.run("wait", handle(created))[0]
    put(f"fan_out_{FAN}_ms", (time.perf_counter() - start) * 1000)
    if out.count("echo: ") != FAN: raise RuntimeError(f"{v.name}: {out}")
    v.archive(created)

def command(key, *args):
    def step(v, r, put):
        ms = v.run(*(a.format(r=r) for a in args))[1]
        put(f"{key}_ms", ms); put(f"{key}_client_cpu_ms", v.cpu)
    return step

def at_rest(v, _, put):
    n, mb = v.memory()
    put("idle_processes", n); put("idle_MB", mb)
    seconds = 1 if SMOKE else 10
    before = cpu_ms([v.pid]); time.sleep(seconds)
    put("idle_cpu_percent", (cpu_ms([v.pid]) - before) / seconds / 10)

def loaded(v, _, put):
    created = v.create(*["hang"] * FAN)
    deadline = time.monotonic() + 60
    while len(v.processes()[1]) < FAN or (v.dir / "pi.log").read_text().count("hang") < v.hung + FAN:
        if time.monotonic() > deadline: raise RuntimeError(f"{v.name}: {FAN} did not start")
        time.sleep(.2)
    v.hung = (v.dir / "pi.log").read_text().count("hang")
    time.sleep(3)
    n, mb = v.memory()
    put(f"processes_while_{FAN}_run", n); put(f"MB_while_{FAN}_run", mb)
    v.archive(created)

STEPS = [command("version", "--version"), command("list", "list", "--json"), command("show", "show", "idle1", "--json"),
         command("change", "set", "idle1", "--model", "x/m{r}"), answer_one]

def main():
    if len(sys.argv) != 4: sys.exit(__doc__)
    out, blood, node = (Path(a).resolve() for a in sys.argv[1:])
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    first = machine()
    if not SMOKE and first["busy_percent"] > QUIET:
        sys.exit(f"not run: other work uses {first['busy_percent']:.0f}% of this Mac, above QUIET={QUIET:.0f}")
    fake = node.parents[2] / "source/bench/rex-hooks/fake-pi.ts"
    if not fake.is_file(): sys.exit(f"no {fake}: build NODE_PACKAGE with bench/reference.sh")
    samples, machines, versions, variants, errors = {}, [dict(first, round=0)], {}, [], []
    done, waited, began, stopped = 0, 0, time.time(), ""
    power_before = power()
    def step(work, r, keep=True):
        for v in variants[:: 1 if r % 2 else -1]:
            work(v, r, lambda key, value: keep and samples[v.name].setdefault(key, []).append(value))
    try:
        for name, cli in (("blood", [str(blood)]), ("node", [str(NODE), str(node / "bin/regent.js")])):
            v = Variant(name, cli, fake)
            variants.append(v); samples[name] = {}; v.hung = 0
            versions[name] = v.run("--version")[0].strip()
            v.pid = v.daemon(); v.processes()
            for i in range(AGENTS): v.create(name=f"idle{i}")
        if REFERENCE not in versions["node"]: raise RuntimeError(f"expected Node {REFERENCE}, got {versions['node']}")
        for work in (*STEPS, fan_out): step(work, 0, keep=False)  # fills caches; not kept
        time.sleep(0 if SMOKE else 5)
        step(at_rest, 0)
        for r in range(1, ROUNDS + 1):
            while machines.append(dict(machine(), round=r)) or (not SMOKE and machines[-1]["busy_percent"] > QUIET):
                if waited >= 300: stopped = f"the Mac stayed busy before round {r}"; break
                time.sleep(10); waited += 12
            if stopped: break
            for work in STEPS: step(work, r)
            if r % 2: step(fan_out, r)
            if r % 5 == 0 or SMOKE: step(loaded, r); time.sleep(0 if SMOKE else 5); step(at_rest, r)
            for v in variants:
                if v.daemon() != v.pid: raise RuntimeError(f"{v.name}: its daemon was replaced")
            done = r
            print(f"round {r} of {ROUNDS} done, {time.time() - began:.0f} s", file=sys.stderr, flush=True)
        machines.append(dict(machine(), round="end"))
    finally:
        for v in variants:
            try: v.close()
            except Exception as e: errors.append(str(e))
        if errors: print("\n".join(errors), file=sys.stderr)
    if errors: sys.exit(1)
    busy = [m["busy_percent"] for m in machines]
    facts = dict(smoke=SMOKE, rounds=done, rounds_asked=ROUNDS, stopped=stopped, began=began, seconds=time.time() - began, waited_seconds=waited, quiet=QUIET, versions=versions, node=NODE.parent.parent.name,
                 cpu=sp.check_output(["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip(), cores=os.cpu_count(),
                 macos=platform.mac_ver()[0], power=[power_before, power()],
                 binary_bytes=blood.stat().st_size)
    out.write_text(json.dumps(dict(facts, machine=machines, samples=samples), indent=1) + "\n")
    if stopped: print(f"INCOMPLETE after {done} rounds: {stopped}")
    if SMOKE: return print(f"smoke passed, no times: {len(samples['blood'])} measurements on each")
    print(f"Other work used {statistics.median(busy):.1f}% of the cores [{min(busy):.1f}–{max(busy):.1f}], over {QUIET:.0f}% before "
          f"{sum(b > QUIET for b in busy)} of {len(busy)} checks. {done} rounds. Power: {facts['power'][0]['source']}, low-power mode {facts['power'][0]['low_power_mode']}\n\n| median [range] (samples) | Blood | Node |\n| --- | ---: | ---: |")
    for key in samples["blood"]:
        cells = [f"{statistics.median(s):.3g} [{min(s):.3g}–{max(s):.3g}] ({len(s)})" for s in (samples[n][key] for n in ("blood", "node"))]
        print(f"| {key} | {cells[0]} | {cells[1]} |")
main()
