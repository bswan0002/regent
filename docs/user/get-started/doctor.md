# Check your setup

`regent doctor` checks everything regent needs and tells you how to fix what's wrong. It changes nothing. It only reads and reports.

```sh
regent doctor
```

## What it checks

- **Node:** a recent enough version.
- **Harnesses:** Claude Code, pi, and Codex are installed, and pi and Codex are new enough.
- **Adapters:** the regent plugin for Claude Code, the pi extension, and the Codex Adapter are in place, so regent can talk to each running agent.
- **Rex:** it's installed and its server is reachable.
- **git:** it's on your PATH, so a Thread can get its own Workspace.
- **The Daemon:** it's reachable and matches the CLI you're running. If no Daemon runs yet, that's fine, because the next regent command starts one.
- **Claude trust, for each Project:** Claude Code trusts the Project's folder.

## Reading the report

Each check prints one line with its status (`ok`, `warn`, or `FAIL`) and what it found. Under each problem, a `fix:` line gives the command to run or the change to make.

```text
ok    node: Node 24.21.0.
ok    claude: Claude Code 2.1.333.
…
FAIL  pi: pi (`pi`) is not on PATH, so pi Threads cannot run.
      fix: Install pi 0.84.4 or later and put it on PATH.
warn  rex: Rex 0.1.0 is installed, but its server is not reachable (…). Born-TUI Claude Threads fall back to Headless, and Attach fails, until it runs.
      fix: Open the Rex app, or run `rex ls` to start its server.
…

1 failed, 1 warning.
```

- A `FAIL` means something won't work until you fix it. `regent doctor` exits nonzero.
- A `warn` means regent still runs, but works around the problem. The line says how.

Run `regent doctor` again after each fix. When it prints `All checks passed.`, [start your first Thread](/get-started/first-thread).

You don't need every Harness. If you only use Claude Code, regent works without pi and Codex, but `regent doctor` keeps reporting them as failures. Once only those remain, you're ready.

For a script or another tool, `regent doctor --json` prints the same report as JSON.
