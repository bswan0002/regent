# Check your setup

`regent doctor` checks everything Regent needs and tells you how to fix what's wrong. It changes nothing unless you add `--fix`. [`regent init`](/get-started/first-thread#_1-set-up-a-project) runs it last, so you've seen this report if you started there.

```sh
regent doctor
```

## What it checks

- **Node:** a recent enough version.
- **Harnesses:** Claude Code, pi, Codex, and OpenCode are installed, and pi, Codex, and OpenCode are new enough. A missing [harness](../reference/glossary.md#harness) fails only when one of your [projects](../reference/glossary.md#project) defaults to it.
- **Adapters:** the Regent plugin for Claude Code, the pi extension, and the Codex and OpenCode adapters are in place, so Regent can talk to each running agent.
- **Rex:** it's on the [daemon](../reference/glossary.md#daemon)'s PATH, which the default layout runs `rex` from, and its server is reachable. When `rex` isn't on PATH, the daemon looks for it in the Rex app.
- **git:** it's on the daemon's PATH, which your Threads' tools come from, so a Thread can get its own workspace. A project that uses the `wt` preset also needs `wt` there, and a recent git.
- **The daemon:** it's reachable and matches the CLI you're running. If no daemon runs yet, that's fine, because the next Regent command starts one.
- **Stuck [Messages](../reference/glossary.md#message):** no [attached](../reference/glossary.md#attached) Thread has a Message that its TUI was handed but never took in, which would hold every later Message to it. `regent doctor --fix` checks the TUI's transcript. If the TUI took the Message in, Regent marks it delivered. If not, Regent sends it again. The TUI stays open.
- **Claude trust, for each project:** Claude Code trusts the project's folder.

## Reading the report

Each check prints one line with its status (`ok`, `warn`, or `FAIL`) and what it found. Under each problem, a `fix:` line gives the command to run or the change to make.

```text
ok    node: Node 24.21.0.
ok    claude: Claude Code 2.1.333.
…
warn  pi: pi (`pi`) is not on PATH, so pi Threads cannot run. No project defaults to pi.
      fix: Install pi 0.84.4 or later and put it on PATH.
…
FAIL  rex: rex is not on the daemon's PATH, so attach cannot open a Thread's TUI in a Rex tab. It is in /Applications/Rex.app/…, which a daemon started now adds to its PATH.
      fix: regent daemon restart
…

1 failed, 1 warning.
```

- A `FAIL` means something won't work until you fix it. `regent doctor` exits nonzero.
- A `warn` means Regent still runs, but works around the problem. The line says how.

Run `regent doctor` again after each fix. When it prints `All checks passed.`, with or without warnings, [start your first Thread](/get-started/first-thread).

You don't need every harness. If you only use Claude Code, `regent doctor` warns that pi, Codex, and OpenCode are missing, and still passes.

For a script or another tool, `regent doctor --json` prints the same report as JSON.
