# Regent

Read README.md for what it is and docs/design.md for why. Make it smaller when you can: a feature stays only while a real workflow needs it and cannot be composed from what is there.

## Do no harm

This Mac also runs its owner's agents, sessions and Regent.

- **Kill only a pid you recorded when you started it.** `pkill`, `pgrep | kill` and matching on a name or path hit other people's processes, as many carry this path in their arguments.
- **Set `REGENT_HOME` to a scratch directory and unset `REGENT_CONFIG_DIR`** before you run a built `regent`. An agent's shell has both, and the second one wins for configuration. `~/.regent*`, `~/.config/regent*` and `~/.local/state/regent*` hold real work.
- **Leave shared settings alone**: `~/.claude*`, `~/.codex`, `~/.pi`, the installed `regent`, and Rex sessions you did not open. Say what should change instead.
- **Keep private data private.** Messages and logs stay out of commits, issues and test fixtures.

## Design

- **Deep modules**: much behaviour behind a small interface. The interface is everything a caller must know, so it includes order, errors and limits, not only the signature.
- **Locality**: one decision lives in one place, so that a change or a bug does too.
- **Test at the seam** where callers meet the module, not past it. The two main seams are `src/inbox.blood`, which decides what happens to a message and has no processes in it (`src/inbox_tests.blood`), and the built binary, for anything that starts or stops a process (`tests/e2e.sh`).
- **Test a view's layout at every width and height**, in busy and long cases too. Assert what always holds: no row is wider than the pane, a failure and a way out are in sight, and the reader keeps their place.
- **One word for one thing**: use the terms of [docs/glossary.md](docs/glossary.md) in code, tests, output and prose. When a term is missing or wrong, fix the glossary in the same change. It is the only design document that a change must keep current.

## Work

- Start with a conversation. Settle what is wanted, then build it: no spec, decision record or ticket is needed first.
- Split a plan that is too large for one pull request into workstreams that run in parallel. **Shared base first**: one owner lands what they share, such as a style, a layout or a test helper, and the others branch from that commit. Each lands in one integration branch, and the integration pull request stays open for the owner to merge.
- Compare with a commit's hash and not with `origin/main`: worktrees share their refs, so another Thread's `git fetch` moves it under you.
- While you work, run only the tests that your change touches: `scripts/test.sh NAME`, where NAME is an end-to-end test, a file in `tests/`, `tui:all`, a source file or part of a unit test's name. Before you commit, run `scripts/check.sh quick`.
- Load the `blood` skill before you write Blood. It is Blood's own, copied for the version in `.blood-version`; update the two together. Paths it names outside its folder, such as `compiler/`, are in Blood's repository at that tag.
- `src/prompt.blood` holds every word that agents read. Try a change to it on a real harness.
- Before you edit `docs/user`, read [docs/user/CONTRIBUTING.md](docs/user/CONTRIBUTING.md).
- When a change is ready, follow the `deliver` skill. It covers review and landing.
- Clean up without being asked. Stop the processes that you started and delete your scratch directories. When a Thread that you created has reported and you need nothing more from it, run `regent archive ID --if-idle`, which also removes its worktree when that is safe. First move what explains an open failure, such as a log or a failed end-to-end run in `build/e2e`, out of the worktree and scratch, and say where it is: ignored files do not keep a worktree.

## Prior art

Before you design something, read how these do it. `scripts/prior-art.sh` clones them into `.repos/`, to read and not to edit.

- Worktrunk: composing commands, configuration in layers, hooks.
- OpenCode: terminal interaction.
- t3code: sessions, and driving the harnesses.
- This repository before Blood, `git show 83eeed60:PATH`: `docs/research` and `docs/adr` record what each harness really does. They are evidence, not decisions to follow.
