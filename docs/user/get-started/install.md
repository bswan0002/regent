# Install

You need:

- Node 24.15 or later, with npm.
- Perl, which the Claude Code plugin's launchers run. macOS ships it.
- Rex, the terminal regent opens TUIs in.
- At least one Harness: Claude Code, pi, or Codex.

Install regent from its latest release:

```sh
npm i -g https://github.com/bswan0002/regent/releases/latest/download/regent.tgz
```

Then [check your setup](/get-started/doctor). Its report gives the command that installs regent's Claude Code plugin.

## Upgrade

Run the install command again. The next `regent` command moves the Daemon to the new build. While a Thread is working or Attached, the Daemon keeps running, and regent tells you to run `regent daemon restart` when you're ready.

To install a specific version, name its release:

```sh
npm i -g https://github.com/bswan0002/regent/releases/download/v0.1.0/regent-0.1.0.tgz
```

## Uninstall

```sh
regent daemon stop
claude plugin uninstall regent@regent
claude plugin marketplace remove regent
npm uninstall -g regent
```

This leaves your Threads' state in `~/.local/state/regent` and your settings in `~/.config/regent`, unless you moved them. Delete them to remove everything.

## Work on regent itself

To run regent from a clone, follow the [development setup in the README](https://github.com/bswan0002/regent#development).
