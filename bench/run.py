"""python3 bench/run.py OUT.json BLOOD_REGENT NODE_PACKAGE NODE_FAKE_PI     (macOS, about a minute)

The same jobs on this regent and on the Node one it replaces, in stores of their own, taking turns.
NODE_PACKAGE is an installed npm package of main and NODE_FAKE_PI its bench/rex-hooks/fake-pi.ts."""
import ctypes, json, os, shutil, statistics, subprocess as sp, sys, tempfile, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROUNDS = int(os.environ.get("ROUNDS", "10"))
AGENTS, FAN = 40, 20

lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
class Rusage(ctypes.Structure):
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(n, ctypes.c_uint64) for n in (
        "user", "system", "pkg_wkups", "int_wkups", "pageins", "wired", "resident", "footprint", "start", "exit")]
def footprint(pid):
    info = Rusage()
    if lib.proc_pid_rusage(int(pid), 0, ctypes.byref(info)): raise RuntimeError(f"no process {pid}")
    return info.footprint / 1e6

class Variant:
    def __init__(self, cli, pi, extra):
        self.dir = Path(tempfile.mkdtemp(prefix="rgb-", dir="/private/tmp"))
        (self.dir / "bin").mkdir(); (self.dir / "bin/pi").symlink_to(pi)
        self.cli = cli
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("REGENT_", "REX_", "CLAUDE"))}
        self.env.update(PATH=f"{self.dir}/bin:{os.environ['PATH']}", SHELL="/usr/bin/true", **extra(self.dir))
        self.n = 0
    def run(self, *args):
        start = time.perf_counter()
        p = sp.Popen([*self.cli, *args], cwd=self.dir, env=self.env, stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE)
        out, err = p.stdout.read(), p.stderr.read()
        _, status, ru = os.wait4(p.pid, 0)
        ms = (time.perf_counter() - start) * 1000
        p.returncode = os.waitstatus_to_exitcode(status)
        if p.returncode: raise RuntimeError(f"{args}: {p.returncode} {err[-500:]} {out[-500:]}")
        self.rss, self.cpu = ru.ru_maxrss / 1e6, (ru.ru_utime + ru.ru_stime) * 1000
        return out.decode(), ms
    def names(self, k):
        self.n += k
        return [f"w{i}" for i in range(self.n - k, self.n)]

class Blood(Variant):
    def __init__(self, bin): super().__init__([bin], HERE / "pi.mjs", lambda d: dict(REGENT_HOME=str(d / "home")))
    def seed(self):
        for i in range(AGENTS): self.run("new", f"t{i}", "-H", "pi")
    list = ("ls", "--json"); show = ("show", "t1")
    def set(self, i): return ("set", "t1", "-m", f"m{i}")
    def ask(self, texts):
        ids = []
        for name, text in zip(self.names(len(texts)), texts):
            self.run("new", name, "-H", "pi"); ids.append(self.run("send", name, text)[0].strip())
        return ids
    def wait(self, ids): return self.run("wait", *ids)[0]
    def ours(self):
        """Processes of regent itself, found through the store: each runner is its harness's parent."""
        out = []
        for f in (self.dir / "home/agents").glob("*.json"):
            pid = json.loads(f.read_text())["pid"]
            if pid: out.append(int(sp.check_output(["ps", "-o", "ppid=", "-p", str(pid)])))
        return out
    def stop(self, ids): self.run("cancel", *ids[:1]); [self.run("cancel", i) for i in ids[1:]]
    def close(self): pass

class Node(Variant):
    def __init__(self, root, pi):
        node = sp.check_output(["node", "-p", "process.execPath"], text=True).strip()
        super().__init__([node, f"{root}/bin/regent.js"], pi, lambda d: dict(
            REGENT_STATE_DIR=str(d), REGENT_CONFIG_DIR=str(d), XDG_CACHE_HOME=str(d / "cache"), REGENT_TEST_RUNNER_PID=str(os.getpid())))
        (self.dir / "projects").mkdir(); (self.dir / "projects/bench.toml").write_text(f'root = "{self.dir}"\n')
        sp.run(["git", "init", "-q"], cwd=self.dir, check=True)
    def seed(self):
        for i in range(AGENTS): self.run("create", "--project", "bench", "--harness", "pi", "--name", f"t{i}")
    list = ("list", "--json"); show = ("show", "t1", "--json")
    def set(self, i): return ("set", "t1", "--model", f"x/m{i}")
    def ask(self, texts):
        self.names(len(texts))
        out = json.loads(self.run("create", "--project", "bench", "--harness", "pi", "--isolation", "shared", "--json", *texts)[0])
        return [out]
    def wait(self, ids):
        out = ids[0]
        key = out.get("batch") or out.get("batchId") or out.get("request") or out.get("requestId")
        if isinstance(key, dict): key = key["id"]
        return self.run("wait", key)[0]
    def ours(self): return [json.loads((self.dir / "daemon.json").read_text())["pid"]]
    def stop(self, ids): pass
    def close(self): self.run("daemon", "stop")

def main():
    out, blood, root, fake = sys.argv[1:]
    variants = dict(blood=Blood(str(Path(blood).resolve())), node=Node(root, Path(fake).resolve()))
    samples = {name: {} for name in variants}
    def put(name, key, value): samples[name].setdefault(key, []).append(value)
    try:
        for v in variants.values(): v.seed()
        time.sleep(1)
        for name, v in variants.items():
            put(name, "idle_processes", 0 if name == "blood" else 1)
            put(name, "idle_MB", 0 if name == "blood" else footprint(v.ours()[0]))
        for r in range(ROUNDS):
            for name in list(variants)[:: 1 if r % 2 else -1]:
                v = variants[name]
                for key, args in dict(version=("--version",), list=v.list, show=v.show, change=v.set(r)).items():
                    put(name, f"{key}_ms", v.run(*args)[1]); put(name, f"{key}_cpu_ms", v.cpu)
                start = time.perf_counter()
                answer = v.wait(v.ask(["hello"]))
                put(name, "new_agent_to_answer_ms", (time.perf_counter() - start) * 1000)
                if "echo: " not in answer: raise RuntimeError(f"{name}: {answer}")
                if r % 3 == 0:
                    start = time.perf_counter()
                    answers = v.wait(v.ask([f"job {i}" for i in range(FAN)]))
                    put(name, f"fan_out_{FAN}_ms", (time.perf_counter() - start) * 1000)
                    if answers.count("echo: ") != FAN: raise RuntimeError(f"{name}: {answers}")
        for name, v in variants.items():
            ids = v.ask(["hang"] * FAN)
            time.sleep(3)
            pids = v.ours()
            put(name, "processes_while_20_run", len(pids)); put(name, "MB_while_20_run", sum(map(footprint, pids)))
            v.stop(ids)
    finally:
        for v in variants.values():
            v.close(); time.sleep(.5); shutil.rmtree(v.dir, ignore_errors=True)
    Path(out).write_text(json.dumps(dict(rounds=ROUNDS, load=os.getloadavg(), samples=samples), indent=1) + "\n")
    print(f"| median of up to {ROUNDS} | Blood | Node |\n| --- | ---: | ---: |")
    for key in samples["blood"]:
        cells = [f"{statistics.median(samples[n][key]):.3g} [{min(samples[n][key]):.3g}–{max(samples[n][key]):.3g}]" for n in variants]
        print(f"| {key} | {cells[0]} | {cells[1]} |")
main()
