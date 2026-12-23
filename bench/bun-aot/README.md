# Node package against compiled Bun

Compares installed regent packages on one Mac: the Node package, the same JavaScript on plain Bun,
and the executables `scripts/bun/build.ts` makes. Results and the recommendation are in
[docs/research/bun-aot.md](../../docs/research/bun-aot.md).

## Run it

It needs macOS (it reads the kernel's per-process CPU and physical footprint), Python 3, and Bun 1.5.0.
These are the commits and settings of the results in `results/2026-12-22/`. `tarballs.txt` has the
tarballs' bytes. Leave the machine alone while it runs.

```sh
export BUN=$(bun -p process.execPath)          # The executable itself, not a version manager's shim.
out=$(mktemp -d) r=lib/node_modules/regent
pack() { npm i -g --prefix "$out/$1" "$2"; stat -f "$1 %z" "$2" >>"$out/tarballs.txt"; }

git switch --detach ad755329 && vp i           # The Node package of main, which the port branched from.
vp run build:package && pack node dist/regent-*.tgz

git switch --detach 24ee4890 && vp i           # The port: its JavaScript for plain Bun, then the executables.
vp run build:package && pack bun dist/regent-*.tgz
for v in jit bytecode aot; do
  vp run build:bun --variant $v && pack $v dist/bun/$v/regent-*.tgz
done

export REGENT_SQLITE_LIB=$out/aot/$r/lib/libsqlite3.dylib
CLI_RUNS=8 python3 bench/bun-aot/run.py run.json node="$out/node/$r" bun=bun:"$out/bun/$r" \
  bun-jit="$out/jit/$r" bun-bytecode="$out/bytecode/$r" bun-aot="$out/aot/$r"      # 10 minutes
python3 bench/bun-aot/soak.py soak.json node="$out/node/$r" bun=bun:"$out/bun/$r" \
  bun-aot="$out/aot/$r"                                                            # 10 minutes
python3 bench/bun-aot/report.py run.json
```

`ROUNDS` (5), `CLI_RUNS` a round (6), and `LOAD_SECONDS` for each of reads and writes (2) set the length.

## What it measures

Each variant has its own state directory, config, Daemon, fake pi, and compile cache, seeded with 40
Threads. A round measures every variant once, and each round starts with a different one, so load
from other work on the machine falls on all of them.

- **CLI**: a process from spawn to exit, against a running Daemon. CPU is `wait4`'s user plus system time.
- **Daemon start**: spawning the Daemon as the CLI does, then connecting to its socket every
  millisecond until it answers. Its migrations have already run.
- **Steady state**: one Node client (`load.ts`) on one connection. After a second of warm-up it reads
  the Thread list in sequence, then renames a Thread, which commits to disk each time.
- **TUI**: a pseudo-terminal, 160 by 50, until `commands` is drawn, then 60 selection moves. Each
  move waits until the TUI has drawn nothing for 50 ms, so every variant draws every move.
- **Codex Adapter**: spawn to its answer to `tools/list`.
- **Memory**: macOS's physical footprint, the number Activity Monitor shows. `list`'s is peak RSS.

`soak.py` runs each Daemon alone on one timetable: 30 seconds idle from 10 seconds after its start,
40 seconds of load, then 30 seconds idle from 5 and from 65 seconds after the load.

It measures no Harness turn: those wait on a model, and run in processes regent only starts.
