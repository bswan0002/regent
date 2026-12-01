# The Daemon is written with Effect; the Adapters stay plain TypeScript

The Daemon's work is supervising child processes: interrupting turns, timeouts, retries with backoff, and releasing a Lease only after its process has exited. Effect's fibers, scopes, and schedules model exactly that. Its Layers are the test seam: the real and fake Driver, Rex executor, clock, and notify command are Layers swapped per test. t3code, regent's main prior art, is written in Effect, so its engine (EventSink, EffectOutbox, EffectWorker) and drivers can be ported nearly line for line rather than translated. The socket protocol is defined once with Effect `Schema`. The Adapters (the Claude hook command, the Claude channel server, and the pi extension) stay plain TypeScript and import only those Schema definitions. The hook runs as a new process on every event and has about 50 ms to start, and the other two run inside the harness processes.

## Considered Options

- **Plain TypeScript with hand-rolled supervision**: rejected. It would reimplement cancellation, resource scopes, and retry schedules, and every port from t3code would be a translation.
- **Effect everywhere, including the Adapters**: rejected. It adds startup cost to the per-event hook and weight inside the harness processes, for no gain.

## Consequences

Effect code is dense. That weakens one of ADR-0009's reasons for TypeScript, that Ben can read the Daemon's code when debugging it. Ben accepted that cost.

## Amendment: the Claude hook command is a Perl script (ticket #5)

The Claude hook command is `plugins/regent/hooks/regent-hook.pl`, not TypeScript. An installed marketplace plugin is copied into Claude Code's plugin cache, so the hook cannot import `src/protocol.ts` from the repo. A Node process also takes about 40 ms of the hook's 50 ms budget just to start, on every event, while Perl starts in a few milliseconds and ships with macOS. The script therefore writes the hello and `claude-hook` frames by hand. A test checks that its protocol version equals `PROTOCOL_VERSION`, and the socket tests run the real script, so a frame the Daemon cannot read fails them.

The hook waits up to one second for the Daemon's result before it exits, so the Daemon records hook events in the order Claude fired them. A Daemon that is down costs nothing: the script finds no socket and exits at once.
