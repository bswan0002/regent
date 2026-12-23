# regent on Bun's ahead-of-time compiler

Written 2026-12-22. Base: `875cbe56`. Bun 1.5.0 (`9749a871a`), Node 24.23.0, Apple M1 Pro, macOS 15.

## Verdict

**Don't adopt it now.** The compiled regent is complete and much lighter: commands take 23 ms, not
78 ms, and the Daemon, TUI, and each Adapter use roughly half the memory or less. What it costs is
the foundation. The compiler is [marked experimental](https://bun.com/docs/compiler/aot) in the
first Bun release that has it, it would run the Daemon that owns the user's durable state, and
regent would own a SQLite build and a build per platform. Three behaviours broke without any build
or type error, and only tests of a real process found them.

Look again when all of these hold:

1. Bun drops "experimental" from `bun compile`.
2. Releases build on macOS and Linux, and `npm i -g` picks the right one.
3. The process tests that run the executable cover attach, waits, and the TUI, not only the CLI and Daemon.

Until then the port is worth keeping as a branch: it adds about 140 lines to
`src` and `bin` and 330 to `scripts`, and the Node package keeps its behaviour.

## Which compiler this is

Bun has two unrelated things that get called AOT:

| Build                                            | What is in the executable                                         | Runs on               |
| ------------------------------------------------ | ----------------------------------------------------------------- | --------------------- |
| `bun build --compile`, or `bun compile --no-aot` | The bundled source, parsed at each start                          | Interpreter, then JIT |
| `bun build --compile --bytecode`                 | JavaScriptCore bytecode as well: no parsing, but not machine code | Interpreter, then JIT |
| `bun compile` (1.5.0 and later)                  | Machine code for every reachable function, npm packages included  | No JIT                |

The port uses the third. `bun build --compile --aot` is its long form. It type checks first, and
regent's build stops on a type error. Regent, Effect, Ink, React, and the Claude Agent SDK all
compile, in 2 to 4 seconds. Some parts are still not machine code:

- **Workers started from a string** run in the interpreter: SQLite's reader, writer, and checkpoint
  workers (`src/sqlite/NodeSqliteClient.ts`) and pi's receipt scan (`src/pi/receipts.ts`). Moving
  each to a file would compile it. That was not done, because the Node package bundles them as strings on purpose.
- **About 60 regular expressions**, most in the Agent SDK, compile at run time.
- **pi's extension** stays JavaScript, because pi loads it into its own process.

`bun compile` builds only for the platform it runs on. `--trim` removed 0.0 MB: the Agent SDK's
`new Function` and dynamic imports in Ink and Effect stop it.

## What the port does

`vp run build:bun` writes an npm tarball with the same layout as `vp run build:package`. One
executable, `bin/regent`, holds the CLI, Daemon, TUI, and the Claude, Codex, and OpenCode Adapters.
Regent already starts each of its processes as `<runtime> <entry file>`, so the executable takes an
entry's path as its first argument and runs that entry (`bin/regent.compiled.ts`). The plugin's
launchers, `ps` checks, doctor, and `regent upgrade` work unchanged. `bin/regent.js` replaces itself with the
executable, so a Node install can upgrade to a compiled one.

| Found on Bun                                                                        | Effect on regent                                                                                                            | In this branch                                                                                                                |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| On macOS, `node:sqlite` is the system's SQLite 3.43.2, yet Bun reports Node 26.12.1 | It has the [WAL-reset corruption bug](async-sqlite.md) that the Node ≥ 24.15 floor exists for, and the version check passed | Ships SQLite 3.54.1, the source Node 24.23.0 bundles, built with Node's options. The check asks SQLite for its version on Bun |
| `console.log` bypasses `process.stdout`                                             | `list --watch` never ended when its reader closed                                                                           | The executable's console writes to the streams                                                                                |
| An uncaught error does not call a patched `process.emit`                            | A crashed TUI left the terminal in the alternate screen with mouse reporting on                                             | `src/tui/screen.ts` listens for `exit`                                                                                        |
| V8 flags, V8's compile cache, and Worker `resourceLimits` do not apply              | The Daemon's heap cap is gone                                                                                               | Flags are left out; memory is lower anyway                                                                                    |

## Measurements

Medians of 5 interleaved rounds (40 samples for each CLI row), with the change from the Node package of the
base commit. [bench/bun-aot](../../bench/bun-aot/README.md) has the method and scripts, and
[the full report](../../bench/bun-aot/results/2026-12-22/report.md) has the spread and the other rows.

|                                | Node package |   Plain Bun | Compiled, JIT | Compiled, bytecode | **Compiled, AOT** |
| ------------------------------ | -----------: | ----------: | ------------: | -----------------: | ----------------: |
| `list --json`, wall            |      77.8 ms |  76.1 (−2%) |    71.9 (−8%) |        34.7 (−55%) |   **23.2 (−70%)** |
| `list --json`, CPU             |      87.0 ms |  93.0 (+7%) |    79.4 (−9%) |        42.3 (−51%) |   **19.2 (−78%)** |
| `rename`, wall                 |      86.9 ms |  83.1 (−4%) |    78.7 (−9%) |        41.5 (−52%) |   **29.1 (−67%)** |
| Daemon ready                   |       225 ms |  184 (−18%) |    181 (−20%) |        97.4 (−57%) |   **80.3 (−64%)** |
| Command that starts the Daemon |       339 ms |  287 (−15%) |    284 (−16%) |         145 (−57%) |    **136 (−60%)** |
| TUI first frame                |       216 ms |  161 (−25%) |    162 (−25%) |        90.6 (−58%) |   **59.5 (−72%)** |
| TUI CPU, 60 key presses        |       859 ms |   782 (−9%) |    746 (−13%) |         769 (−10%) |    **362 (−58%)** |
| Daemon reads a second          |          654 |  953 (+46%) |    975 (+49%) |         955 (+46%) |    **936 (+43%)** |
| Daemon commits a second        |          127 |  140 (+11%) |    142 (+12%) |         139 (+10%) |     **134 (+6%)** |
| Daemon memory, idle            |      88.6 MB | 68.3 (−23%) |   63.1 (−29%) |        56.6 (−36%) |   **38.7 (−56%)** |
| Daemon memory, after load      |       111 MB |  100 (−10%) |     108 (−3%) |         100 (−10%) |   **63.7 (−43%)** |
| TUI memory                     |      75.6 MB | 64.5 (−15%) |   61.9 (−18%) |        48.9 (−35%) |   **25.8 (−66%)** |
| Codex Adapter memory           |      38.6 MB |  35.3 (−9%) |   31.3 (−19%) |        29.0 (−25%) |   **21.0 (−46%)** |
| Installed size                 |      19.3 MB |        19.3 |           149 |                164 |    **102 (5.3×)** |
| Tarball                        |       5.0 MB |         5.0 |          73.6 |               81.6 |   **45.5 (9.1×)** |

What each step buys:

- **Bun itself** makes Daemon reads about 45% faster and changes command time little. AOT adds nothing to
  Daemon throughput: it is slightly behind the JIT.
- **Not parsing at start** gives most of the start-up gain. Bytecode alone gets `list` to 34.7 ms.
- **Machine code** takes it from there to 23.2 ms, and gives nearly all of the TUI's CPU and most of the memory gain.

A compiled install needs no Node, whose executable is 123 MB, but a machine that runs regent usually has one.

### Idle and longer load

`run.py` measures idle CPU for a few seconds, starting 1 second after a load. There, the Bun builds
look worse: 0.6% to 2.3% of a core, against 0.04% on Node. `soak.py` shows that this passes. It took one 30-second
sample of each, so read small differences as noise.

|                                           | Node package | Plain Bun | Compiled, AOT |
| ----------------------------------------- | -----------: | --------: | ------------: |
| Idle CPU, about 10 s after start          |        0.07% |     0.56% |         0.25% |
| Idle CPU, after a load and a longer rest  |        0.04% |     0.07% |         0.04% |
| Wakeups a second, after a load and a rest |          2.6 |       2.8 |           1.7 |
| Memory during 40 s of load, highest       |       131 MB |    149 MB |         82 MB |
| Memory after a load and a rest            |       117 MB |     95 MB |         53 MB |

Both Bun builds gave memory back during the load. Node's grew throughout this short run. Neither shows
what a Daemon does over days.

### Caveats

- One Mac, shared with other agents' work. Load average was 14 at the start, from this branch's own tests,
  and 2 to 4 after the first round. Interleaving spreads that over every variant, and the spreads are narrow.
- The AOT figures are for the base commit's features plus the port. The branch has since merged `main`.
- No Harness turn is measured. A turn waits on a model, so none of this makes an agent faster.
- Linux is built and tested in CI, and not benchmarked.
- Reads and commits come from one client in sequence. Commits are bound by the disk.

## Tests

Only the last two rows run the machine code. The suite on Bun checks the port's JavaScript on Bun's
JIT, which says nothing about the compiler.

| What ran                                                                               | Runtime       | Result                                                                           |
| -------------------------------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------- |
| Baseline: the full suite, on Linux in CI                                               | Node          | CI's `Test 1` to `Test 3` jobs                                                   |
| The suite without the oxlint plugin and V8 compile cache tests (`scripts/bun/test.sh`) | Bun, JIT      | 3,377 passed, 76 skipped, 1 failed                                               |
| 8 files that start a real CLI and Daemon (`scripts/bun/test-compiled.sh`)              | Compiled, AOT | 43 passed, 6 skipped                                                             |
| Package smoke test and upgrades, with no Node on `PATH` (`scripts/smoke-package.sh`)   | Compiled, AOT | Passed: CLI, Daemon, TUI, all four Adapters, doctor, AOT to AOT, and Node to AOT |

- The failure was `landSkill`'s 1-second time budget on a loaded machine. The file passes alone, 19 of 19.
- The 6 skipped cases test V8's compile cache, `NODE_OPTIONS`, or running from a checkout. A package cannot
  pass the last kind: the Node package fails them too.
- In `attachWrapper`, 3 of 8 cases run the executable. Of the TUI, only the smoke test's start and exit do.
- Against real Harnesses, with their own state directory and Rex session, the compiled regent passed one
  Claude round trip, 2 pi tests, 3 OpenCode tests, and 1 Codex attach test. The other live tests were not run on it.
- CI's `Bun` job repeats the build, the smoke test, the upgrade, and both Bun test runs on Linux.

## Why not now

**For.** Commands are what a person and an agent wait on most, and 55 ms off each one is noticeable in
a shell loop. #957 went after the same gain with a warm worker, got `list` to 19.6 ms, and was
reverted in #958 for its second code path. AOT gets close to that on every command with one code path. Memory
falls about 110 MB across a Daemon and TUI, and by about 18 MB for each Thread with an Adapter process.

**Against.**

- **Compiler risk sits under durable state.** Bun's documentation says a wrong proof in the compiler
  [could read or write the wrong memory](https://bun.com/docs/compiler/aot#harden-the-compiled-code). The
  Daemon holds the only copy of Threads, Messages, and Requests. Nothing here showed such a bug, and a day of tests would not.
- **Silent differences.** The three above compiled and type checked. ADR-0009 dropped Bun for this
  kind of surprise, and every Agent SDK, Effect, or Ink upgrade could bring another.
- **SQLite becomes regent's to patch** on macOS. Node does that today.
- **Distribution grows.** One 5 MB tarball that runs anywhere becomes a 45 MB one for each platform. The release
  workflow has only a Linux runner, `regent.tgz` has one fixed name, and `regent upgrade` would need Bun 1.5.0 on the machine.
- **Two runtimes to test.** Vitest's default pool does not run on Bun, and most tests never touch the executable.
- **`REGENT_NODE` stops being Node.** A user's hook or layout that runs its own script with it breaks.

The code is easy to reverse. The cost that lasts is the release and support work.
Bytecode is not a middle way: it has the same Bun differences and SQLite work, a larger package, and half the gain.
