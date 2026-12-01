# regent

regent orchestrates coding agents across harnesses. Each agent is a durable thread that keeps working headless while you're away and hands off to the harness's native TUI (Claude Code or pi) in a Rex tab when you come back. Threads can message and wake each other, delegate work, and wait on replies.

**Status:** early build. The Daemon and its engine run; Threads and Harnesses do not yet. The vocabulary is in [`GLOSSARY.md`](GLOSSARY.md), the decisions are in [`docs/adr/`](docs/adr/), and the spike results are in [`docs/research/`](docs/research/).

## Development

regent runs on Node 24.10 or later, straight from TypeScript (ADR-0009), and uses pnpm.

```sh
pnpm install
pnpm typecheck
pnpm test
./bin/regent.ts daemon status   # starts the Daemon if it is not running
./bin/regent.ts daemon stop
```

The Daemon keeps its socket, lock, database, and log in `$REGENT_STATE_DIR`, or `~/.local/state/regent` when that is unset.

## Acknowledgements

regent owes a large debt to [t3code](https://github.com/pingdotgg/t3code) by T3 Tools. Its orchestration engine is the main inspiration for this project and its main reference material. We study it for nearly every component, and we copy its patterns, and sometimes its code, without shame. Copied code keeps t3code's MIT notice; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). regent is an independent project, not affiliated with or endorsed by T3 Tools, Inc.

## License

[MIT](LICENSE).
