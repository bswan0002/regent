# regent on Bun's ahead-of-time compiler

Written 2026-12-22. Base: `main` at `ad755329`. Port: `24ee4890`. Bun 1.5.0 (`9749a871a`), Node 24.23.0, Apple M1 Pro, macOS 15.

## Verdict

**Don't adopt the ahead-of-time compiler yet. If speed is worth breaking changes, move to Bun with bytecode first.**

The natively compiled regent is complete and much lighter: `list` takes 24 ms, not 79 ms, and the Daemon, TUI,
and each Adapter use about half the memory or less. Its compiler is the problem. It is [marked
experimental](https://bun.com/docs/compiler/aot) in the first Bun release that has it, and it would run the
Daemon that owns the user's durable state.

Bytecode runs on Bun's ordinary engine, and gives 80% of the command speedup and most of the Daemon's start-up gain. It gives
little of the memory gain under load, and almost none of the TUI's CPU gain. So, if regent moves:

1. **Ship the bytecode build and delete the Node package.** One runtime to test, no launchers for Node installs. This
   needs a macOS and a Linux build for each release, and an install that picks the right one.
2. **Run the native build on one machine, with the database backed up.** It is the same source and the same
   layout: `--variant aot` in place of `bytecode`. Make it the default when Bun drops "experimental" and it has held up.

Step 1 is its own ticket. This branch is an experiment and should not merge as it is: it ships both runtimes. It adds about 140
lines to `src` and `bin` and 300 to `scripts`, and the Node package keeps its behaviour.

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
launchers, `ps` checks, and doctor work unchanged, and `regent upgrade` builds the compiled package.
`bin/regent.js` replaces itself with the executable, so a Node install can upgrade to a compiled one.

| Found on Bun                                                                        | Effect on regent                                                                                                            | In this branch                                                                                                                |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| On macOS, `node:sqlite` is the system's SQLite 3.43.2, yet Bun reports Node 26.12.1 | It has the [WAL-reset corruption bug](async-sqlite.md) that the Node ≥ 24.15 floor exists for, and the version check passed | Ships SQLite 3.54.1, the source Node 24.23.0 bundles, built with Node's options. The check asks SQLite for its version on Bun |
| `console.log` bypasses `process.stdout`                                             | `list --watch` never ended when its reader closed                                                                           | The executable's console writes to the streams                                                                                |
| An uncaught error does not call a patched `process.emit`                            | A crashed TUI left the terminal in the alternate screen with mouse reporting on                                             | `src/tui/screen.ts` listens for `exit`                                                                                        |
| V8 flags, V8's compile cache, and Worker `resourceLimits` do not apply              | The Daemon's heap cap is gone                                                                                               | Flags are left out; memory is lower anyway                                                                                    |

## Measurements

Medians of 5 interleaved rounds (40 samples for each CLI row), with the change from the Node package.
[bench/bun-aot](../../bench/bun-aot/README.md) has the method and scripts, and
[the full report](../../bench/bun-aot/results/2026-12-22/report.md) has the spread and the other rows.

|                                | Node package |   Plain Bun | Compiled, JIT | Compiled, bytecode | **Compiled, AOT** |
| ------------------------------ | -----------: | ----------: | ------------: | -----------------: | ----------------: |
| `list --json`, wall            |      78.5 ms |  74.9 (−5%) |    71.6 (−9%) |        34.3 (−56%) |   **23.5 (−70%)** |
| `list --json`, CPU             |      87.1 ms |  91.3 (+5%) |    79.3 (−9%) |        41.8 (−52%) |   **19.0 (−78%)** |
| `rename`, wall                 |      85.8 ms |  81.8 (−5%) |    78.3 (−9%) |        41.8 (−51%) |   **29.8 (−65%)** |
| Daemon ready                   |       217 ms |  179 (−18%) |    179 (−17%) |        96.6 (−55%) |   **74.1 (−66%)** |
| Command that starts the Daemon |       337 ms |  283 (−16%) |    282 (−17%) |         145 (−57%) |    **138 (−59%)** |
| TUI first frame                |       214 ms |  159 (−25%) |    166 (−23%) |        95.9 (−55%) |   **64.3 (−70%)** |
| TUI CPU, 60 key presses        |     2,140 ms |  2,130 (0%) |   1,998 (−7%) |        2,048 (−4%) |  **1,217 (−43%)** |
| Daemon reads a second          |          677 |  953 (+41%) |    991 (+46%) |         989 (+46%) |    **934 (+38%)** |
| Daemon commits a second        |          131 |   135 (+3%) |     135 (+3%) |          132 (+1%) |     **127 (−3%)** |
| Daemon memory, idle            |      85.7 MB | 68.2 (−20%) |   62.8 (−27%) |        56.9 (−34%) |   **38.7 (−55%)** |
| Daemon memory, after load      |       112 MB |  101 (−11%) |     105 (−7%) |        95.0 (−15%) |   **63.3 (−44%)** |
| TUI memory                     |      74.8 MB | 64.4 (−14%) |   62.0 (−17%) |        48.5 (−35%) |   **26.0 (−65%)** |
| Codex Adapter memory           |      38.9 MB | 35.1 (−10%) |   31.5 (−19%) |        29.1 (−25%) |   **20.9 (−46%)** |
| Installed size                 |      19.3 MB |        19.3 |           149 |                164 |    **102 (5.3×)** |
| Tarball                        |       5.0 MB |         5.0 |          73.6 |               81.6 |   **45.5 (9.1×)** |

What each step buys:

- **Bun itself** makes Daemon reads about 40% faster and changes command time little. AOT adds nothing to
  Daemon throughput: it is slightly behind the JIT. Commits wait on the disk, and the runtime does not change them.
- **Not parsing at start** gives most of the start-up gain. Bytecode alone gets `list` to 34.3 ms.
- **Machine code** takes it from there to 23.5 ms, and gives nearly all of the TUI's CPU and most of the memory gain.

A compiled install needs no Node, whose executable is 123 MB, but a machine that runs regent usually has one.

### Idle and longer load

`run.py` measures idle CPU for 3 seconds, 1 second after a load. There, the Bun builds look worse: 0.6% to
1.8% of a core, against 0.03% on Node. `soak.py` shows that this passes. It ran each Daemon alone on the same
timetable, with one 30-second sample for each row, so read small differences as noise.

|                                       | Node package | Plain Bun | Compiled, AOT |
| ------------------------------------- | -----------: | --------: | ------------: |
| Idle CPU, 10 s after start            |        0.10% |     0.46% |         0.17% |
| Idle CPU, 5 s after 40 s of load      |        0.29% |     0.32% |         0.09% |
| Idle CPU, 65 s after the load         |        0.04% |     0.09% |         0.04% |
| Wakeups a second, 65 s after the load |          2.6 |       2.8 |           1.6 |
| Memory during the load, highest       |       133 MB |    146 MB |         82 MB |
| Memory 65 s after the load            |       121 MB |     95 MB |         52 MB |

None of this shows what a Daemon does over days. Bytecode was not in this run.

### Caveats

- One Mac, shared with other agents' work. Load average was 6 after the first round, and 3 to 4
  after the others. Interleaving spreads that over every variant, and the spreads are narrow.
- No Harness turn is measured. A turn waits on a model, so none of this makes an agent faster.
- Linux is built and tested in CI, and not benchmarked.
- Reads and commits come from one client in sequence. Commits are bound by the disk.

## Tests

Only the rows marked "Compiled" run the executable. The suite on Bun checks the port's JavaScript on Bun's
JIT, which says nothing about the compiler.

| What ran                                                                                                     | Runtime            | Result                                                 |
| ------------------------------------------------------------------------------------------------------------ | ------------------ | ------------------------------------------------------ |
| Baseline: the full suite, on Linux in CI                                                                     | Node               | 3,596 passed, 72 skipped                               |
| The suite without the oxlint plugin and V8 compile cache tests, on Linux in CI (`scripts/bun/test.sh`)       | Bun, JIT           | 3,378 passed, 76 skipped                               |
| 8 files that start a real CLI and Daemon, on macOS and Linux (`scripts/bun/test-compiled.sh`)                | Compiled, AOT      | 43 passed, 6 skipped                                   |
| Package smoke test and npm upgrades, with no Node on `PATH`, on macOS and Linux (`scripts/smoke-package.sh`) | Compiled, AOT      | Passed: CLI, Daemon, TUI, all four Adapters, doctor    |
| `regent upgrade`, into a scratch install, on macOS by hand                                                   | Compiled, AOT      | Passed: build, install, Daemon restart, link on `PATH` |
| The same 8 files and smoke test, on macOS                                                                    | Compiled, bytecode | 43 passed, 6 skipped; smoke passed                     |

- On macOS the suite on Bun had one failure, `landSkill`'s 1-second time budget on a loaded machine. The file passes alone.
- The 6 skipped cases test V8's compile cache, `NODE_OPTIONS`, or running from a checkout. A package cannot
  pass the last kind: the Node package fails them too.
- In `attachWrapper`, 3 of 8 cases run the executable. Of the TUI, only the smoke test's start and exit do.
- Against real Harnesses, with their own state directory and Rex session, an earlier AOT build of this branch passed one
  Claude round trip, 2 pi tests, 3 OpenCode tests, and 1 Codex attach test. The other live tests were not run on it.
- No CI job runs a compiled `regent upgrade` or a macOS build. The first version of the port broke `regent upgrade`, and review found it.

## The trade

**For.** Commands are what a person and an agent wait on most, and 45 to 55 ms off each one is noticeable in
a shell loop. #957 went after the same gain with a warm worker, got `list` to 19.6 ms, and was
reverted in #958 for its second code path. A compiled build gets close to that on every command with one code path. With AOT, memory
falls about 97 MB across a Daemon and TUI, and about 18 MB for each Thread with an Adapter process. No agent turn gets faster.

**Against AOT only.** Bun's documentation says a wrong proof in the compiler
[could read or write the wrong memory](https://bun.com/docs/compiler/aot). The Daemon holds the only
copy of Threads, Messages, and Requests. Nothing here showed such a bug, and a day of tests would not.

**Against any move to Bun.**

- **Silent differences.** The ones in the table above compiled and type checked. ADR-0009 dropped Bun for this
  kind of surprise, and every Agent SDK, Effect, or Ink upgrade could bring another. A move needs an ADR that replaces it.
- **SQLite becomes regent's to patch** on macOS. Node does that today.
- **Distribution grows.** One 5 MB tarball that runs anywhere becomes one for each platform, 82 MB with bytecode or 46 MB with AOT.
  The release workflow has only a Linux runner, `regent.tgz` has one fixed name, and `regent upgrade` needs Bun 1.5.0 on the machine.

**Breaking changes.** Ben accepts them if the move is worth it. That removes the cost of supporting two runtimes, and of
`REGENT_NODE` no longer being Node for a user's own hook or layout script. It also lets the SQLite and pi workers become files, which
compiles them. It does not remove the costs above, which are mostly one-time work, except the compiler's risk.
