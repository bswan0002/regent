# Rex hook and layout overhead (#924)

A repeatable local benchmark of what Regent's Rex hooks, layouts and chat commands cost, written
three ways:

- **A**: shell, one `jq` call per field, one `rex` CLI call per step. `follow-parent.a.sh` is
  `docs/user/examples/hooks/follow-parent.sh` as shipped.
- **B**: shell, one `jq` extraction per payload (`@sh` + `eval`), one `rex` CLI call per step.
- **C**: one `rex do --args -` Lua script per payload, with native Rex calls (`rex.call`) where they
  exist. `chat-zoom.c.sh`, `split.c.sh` and `tab.c.sh` are the shipped examples as they are.
  `follow-parent.c.sh` reads the payload in Lua and runs `regent` with `rex.exec`: attach and detach
  have no Rex counterpart, so the nested `regent` call stays.

The variants are in `variants/`. Each does the same thing for the same input; the run checks the
end state after each one, not only its exit status.

## Run it

Needs macOS, a running Rex server (`rex whoami`), `jq`, `cc`, and `vp i` done in the checkout.

```sh
node bench/rex-hooks/run.ts --out /tmp/rex-hooks-924        # about 30 minutes
node bench/rex-hooks/run.ts --quick --out /tmp/rex-hooks-q  # a few minutes, for a smoke test
node bench/rex-hooks/run.ts --only w3chat,w3tui             # one or more workloads
node bench/rex-hooks/report.ts /tmp/rex-hooks-924 > report.md
```

Workloads (`--only` names): `w1` startup and hook replay, `w2` creates, `w2wt` worktree creates,
`w3chat` chat-zoom replay, `w3layout` split and tab layouts, `w3attach` attach/detach through
`regent`, `w3tui` the real `regent tui` driven by keys, `w4` worker/reviewer pairs.

## Isolation and cleanup

- Regent: a fresh `REGENT_STATE_DIR` and `REGENT_CONFIG_DIR` in a temp dir, its own Daemon. Every
  `REGENT_*` variable of the calling shell is dropped. `SHELL=/usr/bin/true` makes the Daemon keep
  the benchmark's PATH, so `pi` is the fake below, never a real one. `PI_CODING_AGENT_DIR` points
  into the temp dir.
- Harness: `fake-pi.ts`, a copy of `test/fixtures/fake-pi.ts` that plays pi's RPC protocol with no
  model. With `FAKE_PI_HANG_ALL=1` a task without `noop` in it keeps working (25 ms bash calls back
  to back) until aborted, so a Request stays active across attach and detach. As an attached TUI it
  waits on its terminal and exits on hangup, as a real TUI does when `regent detach` hangs it up. No
  run uses inference.
- Rex: one session, `bench924-<pid>`, in the running server, with an origin pane and a sibling
  (zoom needs two panes). Nothing touches another session.
- Cleanup, also on SIGINT and SIGTERM: `regent daemon stop` for the benchmark's state dir, and
  `rex kill` of the session by the id `rex new` returned. It then lists processes whose argv holds
  the temp dir and checks the session is gone, and writes both to `leftovers.json`. It kills
  nothing it found by pattern.

## Measurement

- `rtime.c` runs a command and reports its monotonic wall time and the CPU time and peak RSS of the
  command and every descendant it reaped (`getrusage(RUSAGE_CHILDREN)` before and after, to the
  microsecond). The CPU of the Rex server and the Daemon, which the command only messages, is not
  in it: that is launcher CPU.
- Hooks and layouts the Daemon runs are configured as `rtime --log FILE --label L script`, so their
  CPU is measured the same way even though the Daemon reaps them.
- Daemon and Rex server CPU and RSS come from `ps` before and after each segment. The Rex server is
  the user's own and serves other sessions, so its numbers are an upper bound.
- _done_ is trigger to observed completion: the Regent SQLite state (read-only) for attach rows,
  Requests, Threads and pending `hook.run` effects, and `rex session inspect` for panes and zoom.
- Subprocess counts come from one extra run of each hook with counting shims for `jq`, `rex`,
  `regent` and `node` first on PATH. They count execs; the shell's forks for `$(...)` are not
  counted.
- Variants are interleaved in rotating order within each round (ABC, BCA, CAB). Warmup rounds are
  recorded with `warmup: true` and left out of the report. Concurrency is 1.

## Known gaps

- Short-lived processes the Daemon starts other than hooks and layouts (the fake pi, the attach
  wrapper's own `regent attach --here`) are reaped by the Daemon or the Rex server, so only `ps`
  deltas of those long-lived processes see their CPU, and the wrapper's not at all.
- The Rex server's CPU includes the user's other sessions.
- `regent` runs from TypeScript source here (`node bin/regent.ts`). A packaged install runs the
  built JavaScript; compare `regent --version` of both to scale.
