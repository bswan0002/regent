# Install

Before you install Regent, you need these:

- Node 24.15 or later, with npm.
- [Rex](https://superlogical.com/rex) 1.0.0 or later, the terminal multiplexer that your agents' TUIs open in.
- At least one [harness](../reference/glossary.md#harness): Claude Code, pi, Codex, or OpenCode.

Install Regent from its latest release:

```sh
npm i -g https://github.com/bswan0002/regent/releases/latest/download/regent.tgz
```

Then [set up your first project](/get-started/first-thread) with `regent init`. If you use Claude Code, it also installs Regent's plugin for it.

## Upgrade

Run the install command again. The next `regent` command restarts the [daemon](../reference/glossary.md#daemon) on the new build. If a Thread is busy, Regent leaves the daemon running and tells you what to run when you're ready.

To install a specific version, put it in the URL twice. For version 0.1.0:

```sh
npm i -g https://github.com/bswan0002/regent/releases/download/v0.1.0/regent-0.1.0.tgz
```

## Run a commit of main

To run Regent ahead of its releases, build a commit of its repository into a managed install. The build needs git and [Vite+](https://viteplus.dev/guide/) (`vp`).

```sh
regent upgrade          # the latest main; or name a branch, tag, or commit
```

It builds into `~/.local/share/regent`, makes that build live, and restarts the daemon onto it. Point your PATH and Claude Code at the install's `current` link, so each later `regent upgrade` moves them too:

```sh
ln -sfn ~/.local/share/regent/current/bin/regent.js ~/.local/bin/regent
claude plugin marketplace add ~/.local/share/regent/current
```

Earlier builds stay installed. `regent upgrade <commit>` switches back to one without building it again.

## Uninstall

```sh
regent daemon stop
npm uninstall -g regent
```

If you ran `regent upgrade`, also delete `~/.local/share/regent` and the `regent` link you made to it.

If you use Claude Code, also remove Regent's plugin:

```sh
claude plugin uninstall regent@regent
claude plugin marketplace remove regent
```

Uninstalling keeps your Threads' state and your settings. To remove them too, delete `~/.local/state/regent` and `~/.config/regent`, or the directories you set in `REGENT_STATE_DIR` and `REGENT_CONFIG_DIR`.

## Work on Regent itself

To run Regent from a clone, follow the [development setup in the README](https://github.com/bswan0002/regent#development).
