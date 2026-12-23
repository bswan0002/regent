"""python3 bench/bun-aot/soak.py <out.json> <name>=<installed package root> ...  (specs as run.py's)
What run.py's short rounds cannot show: each Daemon's CPU and wakeups when long idle, before any
load and after one, and its memory through a minute of reads and commits. The Daemons idle side by
side, and are loaded one at a time."""
import json, os, shutil, subprocess as sp, sys, time
from pathlib import Path
from run import HERE, LOAD_SECONDS, NODE, THREADS, Variant, usage, wakeups

IDLE = 30

def idle(variants, out, key):
    time.sleep(8)
    before = {v.name: (usage(v.pid())[0], wakeups(v.pid())) for v in variants}
    time.sleep(IDLE)
    for v in variants:
        cpu, wakes = before[v.name]
        out[v.name][key] = dict(cpu_pct=(usage(v.pid())[0] - cpu) / IDLE / 10,
                                wakeups_per_s=(wakeups(v.pid()) - wakes) / IDLE,
                                footprint_MB=usage(v.pid())[1])

variants, out = [Variant(spec) for spec in sys.argv[2:]], {}
try:
    for v in variants:
        out[v.name] = {}
        for i in range(THREADS):
            v.run("create", "--project", "bench", "--harness", "pi", "--name", f"t{i}", "--json")
        v.stop(); v.run("daemon", "status")
    idle(variants, out, "idle_fresh")
    for v in variants:
        load = sp.Popen([NODE, HERE / "load.ts", v.dir / "daemon.sock", "20"], env=v.env, stdout=sp.PIPE, text=True)
        out[v.name]["loaded_MB"] = trail = []
        while load.poll() is None:
            trail.append(round(usage(v.pid())[1], 1)); time.sleep(5)
        out[v.name]["load"] = json.loads(load.stdout.read())
    idle(variants, out, "idle_after_load")
finally:
    for v in variants:
        try: v.stop()
        finally: shutil.rmtree(v.dir, ignore_errors=True)
Path(sys.argv[1]).write_text(json.dumps(out)); print(json.dumps(out, indent=1))
