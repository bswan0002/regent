# Pull request badges follow t3code

The Fleet's pull request badges (#792, #798, #804) were regent's own design: a list of a repository's open pull requests, matched to a workspace by head, a recheck by number for one that left the list, an adaptive cadence, and a refresh when a tool call's summary named `gh pr` or `git push`. A pull request merged before regent first looked never showed, only github.com was read, and the tool-summary matching guessed at what an agent ran. #807 replaces all of it with t3code's design, at commit 73c1866, so the badges find and follow pull requests the way t3code does.

What regent takes from t3code, file by file, is in each ported file's doc comment and in `THIRD_PARTY_NOTICES.md`:

- **Discovery and identity**: a branch's pull request is looked up by head across every state, the open one first, then the most recently updated (`GitManager.branchPullRequest`). The head context comes from git: its upstream, its remote, a fork's owner, and the host. A found pull request must be in the project's repository, must match the head's repository and owner, and is confirmed with a second lookup before it is saved. One merged or closed before the Thread was made is not taken.
- **Host**: the host is the remote's: github.com, an SSH alias of it, a host with a `github` label, `*.ghe.com`, or a host `gh` has a login for. `GH_HOST` and `GH_REPO` apply as they do to `gh`.
- **Triggers**: the start's backfill of up to 64 recently active settled Threads, five attempts each; a Thread's turn end and unsettle, past the cache; its workspace becoming ready, its unarchive, and its rename, through the cache; its settle, once, when its pull request is not merged. `R`, the menu's Refresh pull requests, and `regent pr refresh` read past the cache and the cadence.
- **Cadence**: a sweep each minute. An open pull request is read each sweep, every five minutes once nobody has updated it for half an hour. A closed one, and one whose host answered not found or cannot be read, every fifteen minutes. A merged one, and one closed for a day, never. A branch with no pull request is looked up again by `noPullRequestRechecks`: at most four a sweep, from 30 minutes to a day apart by how long the Thread has been idle.
- **Caching and storage**: lookups go through a read cache that keeps an open result for 60 seconds and any other result for 5 minutes. A failed lookup is cached for 20 seconds, doubling to 15 minutes. The snapshot of each pull request is stored apart from the cache, with the head it was read against. A last-known result is kept through a failure only while git names the same head and remote. A failed read never turns a pull request closed.
- **Errors**: t3code's messages, with a missing CLI, a missing login, and a refused token told apart from a rate limit. A rate-limited host is paused until its limit resets, or for 30 seconds doubling to 15 minutes when GitHub gives no time.
- **Multiple pull requests**: one per branch, as t3code keeps one per Thread.

## Where regent differs

The three differences #807 decided:

- **Transport**: regent calls GitHub through `gh api --include`, which prints the status line and headers t3code's HTTP client reads, instead of fetching with a token `gh` hands over. Only the by-head lookups are ported: a stored pull request is read again by looking up its branch, not by number. The Enterprise token stays restricted to `GH_HOST`, as t3code restricts it.
- **Glyphs**: a badge is a Nerd Font glyph and `#N`, or a letter with `--ascii`, in a terminal row.
- **Ownership**: a badge belongs to the rootmost Thread of an isolated workspace, and its shared descendants don't repeat it. Each checkout of the workspace's repositories is looked up apart, so a multi-repository workspace can show one pull request per repository.

What follows from regent's shape:

- **One sweep**: t3code runs discovery and link sync as two loops over two records, a branch's pull request and a Thread's links. regent has only the branch's, so one sweep applies the link cadence to a branch that has a pull request and `noPullRequestRechecks` to one that has none.
- **No client gate**: regent sweeps whether or not a client is connected, as its Fleet is read by the TUI, the CLI, and the Claude band alike. t3code pauses background reads with no client.
- **Settled Threads**: a settled Thread is not swept, as t3code sweeps only Threads in play; its settle reads it once, and the start's backfill covers the 64 most recently active. After migration 46, a settled Thread past those 64 shows its badge again on its next unsettle or turn, or on `R`.
- **Repository check**: the project's repository is resolved from the workspace's checkout, which shares the project repository's remotes, rather than from the project root. A `GH_REPO` override applies to both alike.
- **Activity**: a Thread's activity time, which spaces its rechecks and orders the backfill, is its latest event.
- **Git state**: git is read fresh for each lookup. t3code memoizes git state between reads and rechecks a settled Thread's state; regent's lookups are few enough not to need it.
- **No t3code-only state**: no `t3-merge-base` or `t3-pull-request` git config (only `gh-merge-base`), no checked-out pull request, no merged-in-head-repository probe, and no t3code branch-name rule when a branch tracks a fork's head. No stacks, watches, tracked folders, or links made from a shell command's output.
- **Writes**: a snapshot is saved when any field a read reports changes, as t3code does, so a title or an update time records an event; #792 recorded only what a badge shows.
- **Rate limits**: a host's pause applies to an explicit refresh too.
- **Remote parsing**: no IPv6 or Windows path remotes.
- **Storage**: migration 46 drops #792's table; the start's backfill and the rechecks find the pull requests again.

## Considered Options

- **Keep the open-list design and add a closed-state lookup**: rejected. It still misses a pull request merged before regent first looked unless every repository's closed list is read, and keeps regent's own cadence apart from the one t3code runs in production.
- **Keep the tool-summary matching beside the turn-end refresh**: rejected. A turn end already reads past the cache, and the matching only guessed at commands, for harnesses whose tool calls the Daemon sees.
- **Read GitHub's REST API with a token from `gh auth token`**: rejected. It puts a token in the Daemon's memory and logs' reach for no gain over `gh api`, which already holds the credential and the host's configuration.
