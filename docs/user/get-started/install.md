# Install

Before you install Regent, you need these:

- Node 24.15 or later, with npm.
- [Rex](https://superlogical.com/rex), the terminal multiplexer that your agents' TUIs open in.
- At least one [harness](../reference/glossary.md#harness): Claude Code, pi, or Codex.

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

## Uninstall

```sh
regent daemon stop
npm uninstall -g regent
```

If you use Claude Code, also remove Regent's plugin:

```sh
claude plugin uninstall regent@regent
claude plugin marketplace remove regent
```

Uninstalling keeps your Threads' state and your settings. To remove them too, delete `~/.local/state/regent` and `~/.config/regent`, or the directories you set in `REGENT_STATE_DIR` and `REGENT_CONFIG_DIR`.

## Work on Regent itself

To run Regent from a clone, follow the [development setup in the README](https://github.com/bswan0002/regent#development).
