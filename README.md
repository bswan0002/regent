# regent

regent orchestrates coding agents across Harnesses. Each agent is a durable Thread that keeps working Headless while you're away. When you come back, you Attach it, and its Harness's native TUI opens in Rex: Claude Code, pi, or Codex. Threads can message and wake each other, delegate work, and wait on replies.

**Docs:** <https://regent.benswanson.dev>, built from [`docs/user/`](docs/user/). Read them to learn how to use regent. This README is for contributors.

**Status:** pre-release. To use regent, install a release with npm, as the [Install page](https://regent.benswanson.dev/get-started/install) says. To work on it, follow [Development](#development) below. Claude Code, pi, and Codex Threads run Headless and Attach in Rex. The vocabulary is in [`GLOSSARY.md`](GLOSSARY.md), the decisions are in [`docs/adr/`](docs/adr/), and the spike results are in [`docs/research/`](docs/research/).

## Development

You need:

- Node, which `vp` provides: the version pinned in `.node-version`. regent runs straight from TypeScript ([ADR-0009](docs/adr/0009-typescript-on-node.md)), so `./bin/regent.ts` needs no build step.
- [Vite+](https://viteplus.dev/guide/) (`vp`), installed globally with `curl -fsSL https://vite.plus | bash`. The checks and scripts below run through `vp`, as in t3code and in CI.
- Rex, and at least one Harness (Claude Code, pi, or Codex), to run regent itself.

```sh
vp i                            # installs dependencies and the pre-commit hook
vp check                        # checks formatting and lints (oxfmt and oxlint)
vp run fmt                      # formats every file
vp run typecheck
vp test run test/cliDaemon.test.ts    # runs one test file
vp run test                     # runs every test except the live tests
vp run test:live                # runs the live tests (below)
vp run knip:check               # finds unused files, exports, and dependencies
vp run docs:cli                 # regenerates the CLI reference from each command's --help
vp run docs:build               # builds the docs site; fails on a dead link
vp run docs:dev                 # serves docs/user and reloads on each change
vp run sync:repos               # clones or updates the prior-art repos in .repos/
```

The toolchain is configured in `vite.config.ts`. The pre-commit hook (`.vite-hooks/pre-commit`) runs `vp staged`. It formats and then lints the staged files. When code or a manifest changes, it also runs `knip:check`. CI (`.github/workflows/ci.yml`) runs `vp check`, `typecheck`, `knip:check`, `docs:cli:check`, `docs:build`, and `test`.

Before you change code, read [`AGENTS.md`](AGENTS.md) and [`CODING_STANDARDS.md`](CODING_STANDARDS.md). Before you change a page in `docs/user/`, read [`docs/user/CONTRIBUTING.md`](docs/user/CONTRIBUTING.md). Issues are in [GitHub Issues](https://github.com/bswan0002/regent/issues).

### Run the live tests

`vp run test:live` sets `REGENT_LIVE=1` and runs every `*.live.test.ts` file. `vp run test` skips these files. They drive the real CLI, Daemon, Rex, and Harnesses: Claude Code on Haiku, pi on your default pi model, and Codex on `gpt-6-luna@low`. They take several minutes and spend real tokens.

Before you run them, set up your machine:

- Make sure that `./bin/regent.ts doctor` passes.
- Trust `~/Dev` in Claude Code. The tests make most of their Projects in temp folders under it.
- Set `defaultProvider` and `defaultModel` in `~/.pi/agent/settings.json`.
- Put `wt` on your PATH, with git 2.43 or later as the first `git` on your PATH. With an older git, the `wt` test skips and says why.
- For the Codex Attach test, create `~/Dev/.regent-live-codex` and trust it in Codex once. The test skips while that folder doesn't exist. Its header in `test/attachCodex.live.test.ts` says how to trust the folder.

Each live test file uses its own temp state and config directories, so it doesn't touch your Daemon. Each file also opens its own scratch Rex sessions and kills them at the end. To run one file, run `REGENT_LIVE=1 vp test run test/pi.live.test.ts`.

To run the live tests against the package instead of the checkout, run `vp run build:package`, then `vp run test:live:package`. The script installs the tarball into a temp npm prefix, and the tests run that install's CLI, Daemon, and Adapters. To run one file, run `scripts/live-package.sh test/pi.live.test.ts`. Claude Code still runs the regent plugin from the marketplace you added, which may be your checkout.

### Run the Daemon

```sh
./bin/regent.ts doctor          # checks your setup and prints the fix for each problem
./bin/regent.ts daemon status   # starts the Daemon if it is not running
./bin/regent.ts daemon restart  # after a git pull, moves the Daemon to the new build
./bin/regent.ts daemon stop
```

By default, the Daemon keeps its state in `~/.local/state/regent`, and regent reads its config from `~/.config/regent`. To experiment without touching your own Threads, set `REGENT_STATE_DIR` and `REGENT_CONFIG_DIR` to temp directories. The [environment variables table](docs/user/reference/config.md#environment-variables) lists the defaults in full.

### Cut a release

A `v*` tag cuts a release with `.github/workflows/release.yml`. Rehearse it first: a manual run builds and smoke-tests the tarball with the version you give it, and stops before it creates a Release.

```sh
gh workflow run release.yml -f version=0.1.0           # dry run
git tag v0.1.0 origin/main && git push origin v0.1.0   # cuts the release
```

A version with a prerelease part, such as `0.1.0-rc.1`, makes a prerelease, which `releases/latest/download/regent.tgz` skips. A tag that isn't a semver version fails the build and creates no Release.

## Acknowledgements

regent owes a large debt to [t3code](https://github.com/pingdotgg/t3code) by T3 Tools. Its orchestration engine is the main inspiration for this project and its main reference material. We study it for nearly every component, and we copy its patterns, and sometimes its code, without shame. Copied code keeps t3code's MIT notice; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). regent is an independent project, not affiliated with or endorsed by T3 Tools, Inc.

## License

[MIT](LICENSE).
