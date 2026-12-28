# Regent

Regent runs coding agents as named Threads that send each other messages. A Thread is an inbox, a session, and a harness: Claude Code, pi, Codex, OpenCode, or any command. A local daemon starts a Thread when a message arrives and keeps the state while nobody is watching.

```console
$ regent new fixer -H claude -m haiku
fixer
$ regent send fixer "Why does test/login fail?" --wait
The clock is mocked in setup but not in the retry path...
$ regent attach fixer --here       # the same session, in Claude Code's own TUI
```

Regent has two ideas:

- A **Message** is a Request, a note, or the Reply to a Request. The final text of a turn is the Reply.
- A Request stays open until every Request sent for it has ended. An agent can hand work to others and end its turn. Each Reply wakes it again.

Workflows are yours to build from shell commands, roles, hooks, and Markdown skills. Regent ships none.

The user documentation is at <https://regent.benswanson.dev>, built from [docs/user](docs/user).

> [!WARNING]
> This is a draft rewrite in [Blood](https://blood-lang.org), and it does not yet do everything that the Node Regent on `main` does. [docs/parity.md](docs/parity.md) lists what has been verified and what is open. It uses the Node Regent's directories: it reads the same settings, projects, and TOML roles, and starts with a database of its own and no Threads.

## Install

You need:

- macOS 15 or later on Apple silicon, or Linux with glibc 2.31 or later on x86-64-v3 or arm64 (Armv8.2, such as Graviton2 or Raspberry Pi 5).
- Node 20 or later, with npm. npm installs and upgrades Regent, and Claude Threads run on Node.
- The harnesses that you want to use, on your `PATH` and signed in.

> [!IMPORTANT]
> The rewrite has no release yet, so [build it from source](#build-from-source) for now. Until its first stable release, the first command below installs the Node Regent. Prereleases need the second command.

Install Regent from its latest release:

```sh
npm i -g https://github.com/bswan0002/regent/releases/latest/download/regent.tgz
regent --version
```

The package holds a ready program for each of these systems, so nothing is compiled.

To install one version, such as a prerelease, put it in the address twice. The [releases page](https://github.com/bswan0002/regent/releases) has the command for each:

```sh
npm i -g https://github.com/bswan0002/regent/releases/download/vX.Y.Z/regent-X.Y.Z.tgz
```

If you have the Node Regent, npm replaces its `regent` command. The rewrite reads the same settings but starts with no Threads, and leaves the old database where it is. Run the old version's `regent daemon stop` first. Both use the Claude Code plugin `regent@regent`, so run `regent doctor` afterwards, which tells you if Claude Code still loads the old one.

### Build from source

To run a commit that has no release, you also need Clang 16 or later, Git, and curl. From a clone of this branch:

```sh
scripts/install.sh               # or name another directory on your PATH
~/.local/bin/regent --version
```

The script builds the commit that is checked out into `~/.local/share/regent`, and links `~/.local/bin/regent` to it. The installed build does not need the clone. The script refuses to replace a `regent` that it did not install, such as the one from npm. If `regent upgrade` installed your Node Regent, it is in the same directory: the script moves the links to the new build and prints how to go back.

## Try it without a model

A Thread can run any command, so you can see how messages work before you spend a token. A scratch `REGENT_HOME` keeps the trial away from your own state:

```sh
export REGENT_HOME=$(mktemp -d)/store
unset REGENT_CONFIG_DIR        # an agent's shell has it, and it would win
regent new shout -- tr a-z A-Z             # the message is the command's stdin
regent send shout "hello" --wait           # HELLO
regent run -- sh -c 'sleep 2; echo built'  # returns an id at once
sleep 3; regent inbox                      # the output arrives as a Reply
regent ls
regent daemon stop
unset REGENT_HOME
```

The first command starts the daemon. You do not start it yourself.

## Set up a project

Run `regent init` in a repository. It declares the project, offers to install the Claude Code plugin, and checks your tools:

```sh
cd ~/code/site
regent init
regent doctor       # run the checks again at any time
```

Doctor prints a fix beside each problem. The project is one file, `~/.config/regent/projects/site.toml`. [docs/configuration.md](docs/configuration.md) describes every key.

A project is optional. Without one, a Thread runs in the current directory. Isolated worktrees and project roles need a project.

Names belong to a project. Inside `site`, `fixer` means that project's Thread. From elsewhere, write `site:fixer`. Write `:fixer` for a Thread that has no project.

## Hand out work

Start a Thread with a task, and let it hand out more:

```sh
regent create "Ask a pi agent and a Codex agent to each review the last commit. Tell me what they agree on." --name boss
regent ls          # boss waits while its two agents run
regent inbox       # the answer, when it is ready
```

`create` prints the Thread's name, the Request's id, and what the Thread runs, and returns. The Reply goes to your inbox. `regent wait ID` waits for it instead, and `regent peek boss` follows the work.

Each agent learns its name and how to reach the others when its session starts. It can use Regent's tools or run `regent` in its shell. Both do the same things.

`regent send NAME "..."` sends a note, which wakes the Thread and expects no answer. Add `--ask` for a Request, or `--wait` to send a Request and wait for its Reply. If the Thread is in a turn, `--mode` decides what happens:

| Mode | Delivery |
| --- | --- |
| `queue` (default) | after the current turn |
| `steer` | into the current turn, at the next point where the harness reads input |
| `interrupt` | stops the current turn and goes first |

## Answer what needs you

`regent inbox` shows your mail and what is blocked on you:

```sh
regent inbox
regent answer m17 "Use the staging key"
regent approve approval-3        # add --session to allow that call for the session
regent deny approval-3 "Not on main"
```

An approval appears when a harness wants to run a tool that its permission mode does not allow by itself. A question appears when an agent runs `regent ask`. The Request that it is working on waits for your answer.

Some limits stop runaway work:

- Messages from agents spend a Thread's wake budget, 20 by default. When it runs out, the Thread holds its mail. Write to the Thread, or run `regent budget NAME --reset`.
- An agent can nest Threads four deep and keep eight children alive. The limits do not apply to you.
- When an account hits a usage limit, its Threads pause and continue after the reset. Set `resume_after_usage_limit = false` to stop that.

## Watch the fleet

`regent tui` opens the Fleet, a live tree of Threads. Press `?` for its keys. These are the ones to start with:

| Key | Action |
| --- | --- |
| `Enter` | read and write in the Thread's Chat |
| `o` | attach to its native TUI |
| `i` | open the Inbox |
| `n` | jump to the next Thread that needs you |
| `m` | open the menu for a Thread |
| `Ctrl+P` | search Threads and commands |

In a Chat, type `@` to pick a skill, a file, or a directory, and `/` to pick a Chat command.

## Attach to a session

`regent attach NAME` opens the Thread's session in its harness's own TUI. By default it opens a [Rex](https://superlogical.com/rex) tab. `--here` uses this terminal, and [a layout](docs/configuration.md#layouts) can use any other terminal. `--dry-run` shows which layout applies.

Messages keep arriving while you use the TUI, and a turn that you type is not taken for the Reply to a Request. The harnesses differ in who owns the session:

- **Claude Code and pi:** the TUI takes over from the headless process at the next tool boundary. When you close the TUI, unfinished Requests continue without a terminal.
- **Codex and OpenCode:** the TUI joins the server that Regent already runs. When you close the TUI, the server keeps going.

Pressing `Esc` in the TUI stops the turn but leaves its Request open. `regent detach NAME` closes the TUI from elsewhere. An agent or a hook that runs it cannot close a TUI that you opened or typed in, unless it adds `--force`.

A Claude Code TUI receives messages through a hook that Regent loads for that session. If your organization's managed settings allow the `regent@regent` plugin as a channel, Regent uses the channel instead. Claude Code can still refuse the channel, for example when you use an API key, and shows "Channels are not currently available". Regent then changes to the hook. If Regent cannot tell whether Claude read a message, for example after Claude restarts its channel, it does not send the message again by itself. That message then holds back later ones, and `regent doctor` names it after a minute. To recover, run `regent detach NAME`, then [`regent attach NAME --idle-wake hook`](docs/commands.md#regent-attach).

## Harnesses

| Harness | What Regent runs | Permission mode |
| --- | --- | --- |
| `claude` | the Claude Agent SDK, with the `claude` on your `PATH` | Claude Code's own, with approvals in your Inbox |
| `pi` | `pi --mode rpc` with a Regent extension | advisory only, because pi has no permission modes |
| `codex` | a private `codex app-server` for each Thread | mapped to Codex's sandbox and approval policy |
| `opencode` | a private `opencode serve` for each Thread | mapped to OpenCode's permission rules |
| a command | the command after `--`, once for each turn | none |
| `none` | nothing | none |

A harness stays warm for two minutes after its last turn, so that a quick exchange does not pay for a start each time. It uses your existing sign-in and settings. `regent set NAME` changes the model, effort, permission mode, or harness of an idle Thread. With `--harness`, add `--brief` to have the old harness write a summary for the new one.

For `none`, your own program takes the turn: `regent next NAME` claims it, and `regent settle NAME` reads the answer from stdin.

### Sandboxes

A command in a sandbox can reach Regent only if the sandbox lets it connect to the daemon's Unix socket. Codex's `workspace-write` sandbox does not, so `regent` fails in a Codex shell. Codex agents should use the `regent_` tools instead, which run outside that sandbox.

A Thread that a sandboxed agent creates does not inherit the sandbox. The daemon starts it with the permission mode of its own role or project. A command that the agent gives to `regent run`, `--workspace`, or the `regent_wait` tool runs outside the sandbox too. Give Regent's tools only to an agent that you trust to start such work.

## Compose a workflow

| You want | Compose |
| --- | --- |
| Two reviewers, one wake-up | `regent create "Review the API" "Review the tests"` |
| One wake-up from Threads that exist | `regent send r1 "..." --join; regent send r2 "..." --join`, then end the turn |
| A wake-up when CI ends | `regent run -- gh pr checks 12 --watch` |
| A worktree for a Thread | `regent create "Fix #12" --name fix-12 --isolation isolated` |
| A reusable kind of agent | [a role](docs/configuration.md#roles), then `regent create "Ticket 12" -r worker` |
| Something done on an event | [a hook](docs/configuration.md#hooks) |
| A reminder | `regent send NAME "Check the deploy" --after 2h` |
| A script as an agent | `regent new triage -- ./triage.sh` |
| Your own subcommand | a program called `regent-NAME` on your `PATH` |

[docs/user/examples](docs/user/examples/README.md) has whole workflows to copy, such as a worker whose pull request starts its reviewer. If you know the Node Regent's guides, [docs/guides.md](docs/guides.md) lists what differs here.

Commands take `--json` for scripts. `regent COMMAND --help` lists the options of a command, [docs/commands.md](docs/commands.md) explains them all, and [docs/glossary.md](docs/glossary.md) defines the terms.

[docs/commands.md](docs/commands.md#exit-codes) lists the exit codes. `regent wait` returns `0` for a Request that failed, and `regent send --wait` returns `1`.

A script that is an agent receives the message on stdin. `REGENT_AGENT` holds its Thread's name, and `REGENT_MESSAGE` holds the message's id.

## When something goes wrong

| Look at | Command |
| --- | --- |
| Tools, sign-in, and stuck deliveries | `regent doctor`, then `regent doctor --fix` |
| What a Thread is doing | `regent peek NAME` |
| What its process printed | `regent log NAME` |
| Its turns, messages, and waits | `regent show NAME` and `regent history NAME` |
| The daemon | `regent daemon status`, and `logs/regent.log` in the home |

- **A harness or its host dies.** The daemon starts the turn again, up to three attempts, and then fails the Request. If Regent cannot tell whether the harness read a message, it sends the message again with a warning that it may be a repeat.
- **The daemon dies or restarts.** Turns keep running in their own processes. The next command starts a daemon, which reconnects to them. `regent daemon restart` does the same on purpose.
- **You want everything to stop.** `regent daemon stop` closes the running harnesses and TUIs. Their Requests stay open and continue when the daemon next starts.
- **The Mac or server reboots.** Nothing starts at login. Run `regent up` or any other command that needs the daemon.

## State and safety

State lives in `~/.local/state/regent`, in a directory that only you can open. [docs/configuration.md](docs/configuration.md#where-files-live) says what moves it. It holds a SQLite database, the logs, and pi's sessions. The other harnesses keep their sessions where they always do.

- Regent never prunes messages, history, or logs. They contain prompts and tool output, so keep secrets out of both.
- Regent is not a security boundary between agents. Every agent runs as your user. The daemon checks which Thread a call comes from to keep the record honest, but a process with your permissions can read the database.
- Archiving a Thread removes its worktree only if it is clean and unused and its commits are pushed or merged. Otherwise Regent keeps it and tells you.

## Upgrade or remove

If you installed Regent with npm, run the install command again. The next `regent` command moves the daemon to the new version. If a Thread is busy, it leaves the daemon alone and tells you.

```sh
regent daemon stop && npm uninstall -g regent      # remove it
```

If you built Regent from source, `regent upgrade` builds a branch, tag, or commit, switches to it, and restarts the daemon:

```sh
regent upgrade REF
regent upgrade COMMIT      # an installed commit switches back without a build
regent uninstall --yes     # remove the builds
```

Until the rewrite lands, always name a branch or commit of this version. Without a name, `regent upgrade` tries `main`, which is still the Node Regent, and fails without changing anything. It does not change what npm installed.

Both ways of removing Regent keep your state and configuration. Delete `~/.local/state/regent` and `~/.config/regent` yourself if you do not want them. If you use Claude Code, also run `claude plugin uninstall regent@regent` and `claude plugin marketplace remove regent`.

## Develop

You need Clang 16 or later, Node 20 or later with npm, Python 3, and macOS 15 on Apple silicon or Linux. The first command that you run fetches the rest at pinned versions, and every worktree shares the downloads.

| Command | What it does |
| --- | --- |
| `scripts/build.sh` | builds `build/regent` as a release has it. `--dev` optimizes less and is quicker |
| `scripts/test.sh NAME...` | runs an end-to-end test by name, such as `codex_driver`, the ones that use a file, such as `tests/hooks.py`, or the ones that drive a screen, `tui:all`. Also runs the unit tests of a file, such as `src/inbox.blood`, or the ones with NAME in their name. Without a name, it runs all unit tests |
| `scripts/test.sh --repeat 30 NAME` | runs 30 copies of an end-to-end test side by side, to find a race. Says how many failed, and shows the log of the first |
| `scripts/shots.sh` | saves pictures of the TUI's main screens, with synthetic data, in `build/shots`. Name scenes and sizes for only those, such as `scripts/shots.sh inbox 100x30` |
| `scripts/shots.sh --against COMMIT` | builds COMMIT too, plays the same scenes on both, and saves only the screens in which a character or a style differs: before, after, and with the changed cells marked. It names the size, the keys and the first cell of each. CI does this for each pull request, and links the pictures from the summary of its run |
| `scripts/check.sh quick` | checks whitespace, types, lint, dead code, the adapters, and licenses, in seconds |
| `scripts/check.sh` | runs unit, crash, end-to-end and package tests, as CI does on Linux only. On a Mac, checkouts take turns |
| `cd docs/user && npm ci && npm run build` | builds the docs site, as CI also does |
| `claude plugin test plugins/regent` | tests the Claude Code plugin, as CI also does |
| `scripts/package.sh` | builds the npm package of a release and tries it. Needs Apple silicon or Linux on x86-64, and `unzip` |

To run the quick check before each commit in one worktree, use its `pre-commit` hook. It checks the files as they are, also what you did not stage.

```sh
git config extensions.worktreeConfig true
git config --worktree core.hooksPath .githooks
```

Set `REGENT_HOME` to a scratch directory and unset `REGENT_CONFIG_DIR` before you run a development build. [AGENTS.md](AGENTS.md) has the rules for changes, and [docs/design.md](docs/design.md) explains the architecture. [docs/evaluation.md](docs/evaluation.md) is the historical comparison that led to the rewrite.

### Cut a release

A `v*` tag makes a GitHub Release with `.github/workflows/release.yml`. One Linux job builds the tarball for every platform, and it is tried on Linux x86-64 and arm64.

**Test on a Mac before you tag.** Nothing in CI runs the macOS program, and a tag publishes it to everyone. On a Mac, run `scripts/check.sh` at the commit, and then rehearse the release and try the tarball that Linux built:

```sh
gh workflow run release.yml --ref BRANCH -f version=X.Y.Z    # builds and tries it, and stops
gh run download RUN --name regent --dir DIR
scripts/smoke-npm-package.sh DIR/regent-X.Y.Z.tgz            # on a Mac
git tag vX.Y.Z COMMIT && git push origin vX.Y.Z              # makes the Release
```

`scripts/package.sh` builds a tarball of version `0.0.0-dev` on a Mac and tries it, and `scripts/npm-package.sh X.Y.Z DIR` only builds one. A version with a prerelease part, such as `1.2.3-rc.1`, makes a prerelease, which `releases/latest` skips. A tag that is not a version, or that has build metadata (`+...`), fails the build and makes no Release. Do not move a tag: a new version is cheaper.

## License

MIT. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
