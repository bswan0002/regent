# Install

Before you install Regent, you need these:

- macOS 15 or later on Apple silicon, or Linux with glibc 2.31 or later. On Linux, the processor is x86-64-v3, or arm64 from Armv8.2, such as Graviton2 or Raspberry Pi 5.
- npm, to install Regent. Claude Code Threads also need Node 20 or later.
- [Rex](https://superlogical.com/rex), the terminal multiplexer that your agents' TUIs open in.
- At least one [harness](../reference/glossary.md#harness), on your PATH and signed in: Claude Code, pi, Codex, or OpenCode.

Install Regent from its latest release:

```sh
npm i -g https://github.com/bswan0002/regent/releases/latest/download/regent.tgz
```

Then [set up your first project](/get-started/first-thread) with `regent init`. If you use Claude Code, it also installs Regent's plugin for it.

::: warning If you used version 0.12 or earlier
Run the earlier version's `regent daemon stop` first. This version replaces the earlier `regent` command and starts fresh. It doesn't read the earlier version's Threads or settings, and leaves both where they are.
:::

## Upgrade

Run the install command again. The next `regent` command restarts the [daemon](../reference/glossary.md#daemon) on the new build. If a Thread is busy, Regent leaves the daemon running and tells you so. Run `regent daemon restart` when you're ready.

To install a specific version, or any prerelease, put the version in the URL twice. For version 1.0.0:

```sh
npm i -g https://github.com/bswan0002/regent/releases/download/v1.0.0/regent-1.0.0.tgz
```

## Run a commit of main

To run Regent ahead of its releases, build a commit of its repository into a managed install. The build needs Git, curl, and Clang 16 or later.

```sh
regent upgrade          # the latest main; or name a branch, tag, or commit
```

It builds into `~/.local/share/regent`, makes that build live, and restarts the daemon onto it. Point your PATH and Claude Code at the install's `current` link, so each later `regent upgrade` moves them too:

```sh
ln -sfn ~/.local/share/regent/current/regent ~/.local/bin/regent
claude plugin marketplace add ~/.local/share/regent/current
claude plugin install regent@regent    # if it isn't installed yet
```

Regent keeps the last three builds. `regent upgrade <commit>` switches back to one without building it again.

## Uninstall

If you use Claude Code, remove Regent's plugin:

```sh
claude plugin uninstall regent@regent
claude plugin marketplace remove regent
```

Then stop the daemon and remove Regent:

```sh
regent daemon stop
npm uninstall -g regent
```

If you ran `regent upgrade`, run `regent uninstall --yes` before the last command. It removes the builds. Then delete the `regent` link you made to them.

Uninstalling keeps your Threads' state and your settings. To remove them too, delete `~/.regent-blood` and `~/.config/regent-blood`, or the directories you set in `REGENT_HOME` and `REGENT_CONFIG_DIR`.

## Work on Regent itself

To run Regent from a clone, see [Develop in the README](https://github.com/bswan0002/regent#develop).
