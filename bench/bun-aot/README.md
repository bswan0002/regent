# Node package against compiled Bun

Compares installed regent packages on one Mac: the Node package, the same JavaScript on plain Bun,
and the executables `scripts/bun/build.ts` makes. Results and the recommendation are in
[docs/research/bun-aot.md](../../docs/research/bun-aot.md).

## Run it

It needs macOS (it reads the kernel's per-process CPU and physical footprint), Python 3, and Bun 1.5.0.

```sh
export BUN=$(bun -p process.execPath)          # The executable itself, not a version manager's shim.
base=$(mktemp -d) out=$(mktemp -d)
# The Node package of the commit to compare with, built in a checkout of it.
vp run build:package && npm i -g --prefix "$base" "$PWD"/dist/regent-*.tgz
# This branch: the JavaScript plain Bun runs, then each executable.
vp run build:package && npm i -g --prefix "$out/js" "$PWD"/dist/regent-*.tgz
for v in jit bytecode aot; do
  node scripts/bun/build.ts --variant $v --out "$out/build-$v"
  npm i -g --prefix "$out/$v" "$out/build-$v"/regent-*.tgz
done
r=lib/node_modules/regent
export REGENT_SQLITE_LIB=$out/aot/$r/lib/libsqlite3.dylib
python3 bench/bun-aot/run.py result.json node="$base/$r" bun=bun:"$out/js/$r" \
  bun-jit="$out/jit/$r" bun-bytecode="$out/bytecode/$r" bun-aot="$out/aot/$r"
python3 bench/bun-aot/report.py result.json
# Long idle and memory over 40 s of load; four minutes for three variants.
python3 bench/bun-aot/soak.py soak.json node="$base/$r" bun=bun:"$out/js/$r" bun-aot="$out/aot/$r"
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
- **TUI**: a pseudo-terminal, 160 by 50, until `commands` is drawn, then 60 selection moves.
- **Codex Adapter**: spawn to its answer to `tools/list`.
- **Memory**: macOS's physical footprint, the number Activity Monitor shows. `list`'s is peak RSS.

It measures no Harness turn: those wait on a model, and run in processes regent only starts.
