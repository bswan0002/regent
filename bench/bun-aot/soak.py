"""python3 bench/bun-aot/soak.py <out.json> <name>=<installed package root> ...  (run.py's specs)
Each variant's Daemon runs alone, on one timetable: idle, 40 s of load, idle, and idle later."""
import json, subprocess as sp, sys, time
from pathlib import Path
from run import HERE, NODE, Variant, usage, wakeups

WINDOW = 30

def idle(pid, rest):
    time.sleep(rest)
    cpu, wakes = usage(pid)[0], wakeups(pid)
    time.sleep(WINDOW)
    return dict(cpu_pct=(usage(pid)[0] - cpu) / WINDOW / 10,
                wakeups_per_s=(wakeups(pid) - wakes) / WINDOW, footprint_MB=usage(pid)[1])

def soak(v):
    v.seed(); v.stop(); v.run("daemon", "status")
    pid = v.pid()
    result = {"idle_10s_after_start": idle(pid, 10), "loaded_MB": []}
    load = sp.Popen([NODE, HERE / "load.ts", v.dir / "daemon.sock", "20"], env=v.env, stdout=sp.PIPE, text=True)
    while load.poll() is None:
        result["loaded_MB"].append(round(usage(pid)[1], 1)); time.sleep(2)
    result["load"] = json.loads(load.stdout.read())
    result["idle_5s_after_load"] = idle(pid, 5)
    result["idle_65s_after_load"] = idle(pid, 30)
    return result

out = {}
for spec in sys.argv[2:]:
    v = Variant(spec)
    try: out[v.name] = soak(v)
    finally: v.remove()
    print(v.name, json.dumps(out[v.name]), flush=True)
Path(sys.argv[1]).write_text(json.dumps(out))
