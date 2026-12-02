# Install

regent has no supported install path yet. There's no release, package, or installer, so it runs from a clone of its repository.

To try it now, follow the [development setup in the README](https://github.com/bswan0002/regent#development). You need:

- [Vite+](https://viteplus.dev/guide/) (`vp`), which provides pnpm and the Node version pinned in `.node-version`.
- Rex, the terminal regent opens TUIs in.
- At least one Harness: Claude Code, pi, or Codex.

```sh
git clone https://github.com/bswan0002/regent
cd regent
vp i
alias regent="$PWD/bin/regent.ts"   # these docs call it regent
```

Then [check your setup](/get-started/doctor).
