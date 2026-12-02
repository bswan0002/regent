# regent

regent orchestrates coding agents across harnesses. Each agent is a durable thread that keeps working headless while you're away and hands off to the harness's native TUI (Claude Code or pi; Codex runs Headless so far) in a Rex tab when you come back. Threads can message and wake each other, delegate work, and wait on replies.

**Docs:** <https://regent.benswanson.dev>

**Status:** early build. The Daemon and its engine run; Threads and Harnesses do not yet. The vocabulary is in [`GLOSSARY.md`](GLOSSARY.md), the decisions are in [`docs/adr/`](docs/adr/), and the spike results are in [`docs/research/`](docs/research/).

## Development

regent runs on Node 24.15 or later, straight from TypeScript (ADR-0009), and uses pnpm.

```sh
pnpm install                    # also installs the pre-commit hook
pnpm typecheck
pnpm test                       # vp test run
pnpm test:live                  # the opt-in Real-Harness contract suite (below)
pnpm lint                       # oxlint, through vp lint
pnpm fmt                        # oxfmt, through vp fmt; pnpm fmt:check only reports
pnpm knip:check                 # unused files, exports, and dependencies
pnpm docs:build                 # builds the docs site (docs/user); fails on a dead link
pnpm docs:preview               # serves that build; pnpm docs:dev live-reloads instead
./bin/regent.ts daemon status   # starts the Daemon if it is not running
./bin/regent.ts daemon stop
./bin/regent.ts daemon restart  # after a git pull, moves a busy Daemon to the new build
```

The toolchain is [Vite+](https://viteplus.dev) (`vp`), configured in `vite.config.ts`, as in t3code. The pre-commit hook (`.vite-hooks/pre-commit`) runs `vp staged`: it formats and then lints the staged files, and runs knip when code or a manifest changes.

`pnpm test:live` runs the `*.live.test.ts` files against real Claude Code (on Haiku), pi (on your default pi model), and Rex, in temp Projects under `~/Dev`; `pnpm test` skips them. They take several minutes and spend real tokens. They need `./bin/regent.ts doctor` to pass, and they open, then kill, their own scratch Rex sessions.

The Daemon keeps its socket, lock, database, and log in `$REGENT_STATE_DIR`, or `~/.local/state/regent` when that is unset.

## Acknowledgements

regent owes a large debt to [t3code](https://github.com/pingdotgg/t3code) by T3 Tools. Its orchestration engine is the main inspiration for this project and its main reference material. We study it for nearly every component, and we copy its patterns, and sometimes its code, without shame. Copied code keeps t3code's MIT notice; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). regent is an independent project, not affiliated with or endorsed by T3 Tools, Inc.

## License

[MIT](LICENSE).
