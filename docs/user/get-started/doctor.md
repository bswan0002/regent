# Check your setup

`regent doctor` checks everything Regent needs and tells you how to fix what's wrong. It changes nothing unless you add `--fix`. [`regent init`](/get-started/first-thread#_1-set-up-a-project) runs it last, so you've seen this report if you started there.

```sh
regent doctor
```

## What it checks

- **Node:** a recent enough version.
- **Harnesses:** Claude Code, pi, Codex, and OpenCode are installed, and pi, Codex, and OpenCode are new enough. A missing [harness](../reference/glossary.md#harness) fails only when one of your [projects](../reference/glossary.md#project) defaults to it. With no project yet, that is Claude Code. To use another harness, [declare a project](/get-started/first-thread#_1-set-up-a-project) with `regent init --harness <name>` first.
- **Adapters:** the Regent plugin for Claude Code, the pi extension, and the Codex and OpenCode adapters are in place, so Regent can talk to each running agent. If Claude Code reads the plugin of another Regent, `regent init` points it at this one.
- **Rex:** it's on the [daemon](../reference/glossary.md#daemon)'s PATH, which the default layout runs `rex` from, and it's new enough. When `rex` isn't on PATH, the daemon looks for it in the Rex app. Only a TUI in a Rex tab needs it, so a problem here is a `warn`.
- **git:** it's on the daemon's PATH, which your Threads' tools come from, so a Thread can get its own workspace. A project that uses the `wt` preset also needs `wt` there, and a recent git.
- **The daemon:** it's reachable and matches the CLI you're running. If no daemon runs yet, that's fine, because the next Regent command starts one.
- **Stuck [Messages](../reference/glossary.md#message):** no [attached](../reference/glossary.md#attached) Thread has a Message that its TUI was handed but never took in, which would hold every later Message to it. `regent doctor --fix` checks the TUI's transcript. If the TUI took the Message in, Regent marks it delivered. If not, Regent sends it again, and the TUI stays open. A TUI that was only slow can then get it twice. If a repeat would do harm, run `regent detach <thread>` instead, which closes the TUI and finishes the Message [headless](../reference/glossary.md#headless).
- **Claude trust, for each project that defaults to Claude Code:** Claude Code trusts the project's folder.

## Reading the report

Each check prints one line with its status (`ok`, `warn`, or `fail`), its name, and what it found. Under each problem, an indented line gives the command to run or the change to make.

```text
ok daemon  Daemon 48213 on 0.1.0
ok node  node 24.23.0 (/Users/you/.local/bin/node)
…
fail claude  claude missing from PATH
  Install claude on the daemon's PATH, then run regent daemon restart.
…
warn pi  pi missing from PATH
  Install pi 0.84.4 or later on the daemon's PATH, then run regent daemon restart.
…
```

- A `fail` means something won't work until you fix it. `regent doctor` exits with 1.
- A `warn` means Regent still runs, but something optional is missing or not set up.

Run `regent doctor` again after each fix. When no line says `fail`, [start your first Thread](/get-started/first-thread).

You don't need every harness. If you only use Claude Code, `regent doctor` warns that pi, Codex, and OpenCode are missing, and still passes.

For a script or another tool, `regent doctor --json` prints the same report as JSON.
