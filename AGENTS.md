# Regent

Read README.md for what it is and docs/design.md for why. Make it smaller when you can: a feature stays only while a real workflow needs it and cannot be composed from what is there.

## Do no harm

This Mac also runs its owner's agents, sessions and Regent.

- **Kill only a pid you recorded when you started it.** `pkill`, `pgrep | kill` and matching on a name or path hit other people's processes, as many carry this path in their arguments.
- **Set `REGENT_HOME` to a scratch directory** before you run a built `regent`. `~/.regent` and `~/.local/state/regent` hold real work.
- **Leave shared settings alone**: `~/.claude*`, `~/.codex`, `~/.pi`, the installed `regent`, and Rex sessions you did not open. Say what should change instead.
- **Keep private data private.** Messages and logs stay out of commits, issues and test fixtures.

## Work

- `scripts/test.sh NAME` runs the tests of a change and `scripts/check.sh quick` checks the rest of it before a commit. `scripts/check.sh` is CI, which runs it on Linux only. Run it once on a Mac before a change lands.
- Load the `blood` skill before you write Blood. It is Blood's own, copied for the version in `.blood-version`; update the two together. Paths it names outside its folder, such as `compiler/`, are in Blood's repository at that tag.
- Code that decides what happens to a message goes in `src/inbox.blood`, which has no processes in it, and gets a test there. Code that starts or stops a process gets one in `tests/e2e.sh`.
- `src/prompt.blood` holds every word that agents read. Try a change to it on a real harness.
- To deliver a change, follow the `deliver` skill. `.regent/roles` has the worker and the reviewer.

## Prior art

Before you design something, read how these do it. `scripts/prior-art.sh` clones them into `.repos/`, to read and not to edit.

- Worktrunk: composing commands, configuration in layers, hooks.
- OpenCode: terminal interaction.
- t3code: sessions, and driving the harnesses.
- This repository before Blood, `git show 83eeed60:PATH`: `docs/research` and `docs/adr` record what each harness really does. They are evidence, not decisions to follow.
