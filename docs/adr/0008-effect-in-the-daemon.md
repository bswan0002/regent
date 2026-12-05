# The Daemon is written with Effect; the Adapters stay plain TypeScript

The Daemon's work is supervising child processes: interrupting turns, timeouts, retries with backoff, and releasing a Lease only after its process has exited. Effect's fibers, scopes, and schedules model exactly that. Its Layers are the test seam: the real and fake Driver, Rex executor, clock, and Hook runner are Layers swapped per test. t3code, regent's main prior art, is written in Effect, so its engine (EventSink, EffectOutbox, EffectWorker) and drivers can be ported nearly line for line rather than translated. The socket protocol is defined once with Effect `Schema`. The Adapters (the Claude hook command, the Claude channel server, and the pi extension) stay plain TypeScript and import only those Schema definitions. The hook runs as a new process on every event and has about 50 ms to start, and the other two run inside the harness processes.

## Considered Options

- **Plain TypeScript with hand-rolled supervision**: rejected. It would reimplement cancellation, resource scopes, and retry schedules, and every port from t3code would be a translation.
- **Effect everywhere, including the Adapters**: rejected. It adds startup cost to the per-event hook and weight inside the harness processes, for no gain.

## Consequences

Effect code is dense. That weakens one of ADR-0009's reasons for TypeScript, that Ben can read the Daemon's code when debugging it. Ben accepted that cost.

## Amendment: the Claude hook command is a Perl script (ticket #5)

The Claude hook command is `plugins/regent/hooks/regent-hook.pl`, not TypeScript. An installed marketplace plugin is copied into Claude Code's plugin cache, so the hook cannot import `src/protocol.ts` from the repo. A Node process also takes about 40 ms of the hook's 50 ms budget just to start, on every event, while Perl starts in a few milliseconds and ships with macOS. The script therefore writes the hello and `claude-hook` frames by hand. A test checks that its protocol version equals `PROTOCOL_VERSION`, and the socket tests run the real script, so a frame the Daemon cannot read fails them.

The hook waits up to one second for the Daemon's result before it exits, so the Daemon records hook events in the order Claude fired them. A Daemon that is down costs nothing: the script finds no socket and exits at once.

## Amendment: one command catalogue behind one typed client (#99)

"Defined once with Effect `Schema`" now covers each command, query, and stream, not only the envelope. A module declares each operation it handles (its name, payload Schema, result or event Schema, and whether only Ben may send it) beside its handler, and builds the handler from it (`src/engine/Operation.ts`). One typed client (`src/client/DaemonClient.ts`) is the only code that writes envelopes, apart from the hook script above, whose frames are unchanged. The CLI, the Adapters' agent tools, the Attach wrapper, the TUI, and the tests call it, so a payload or result change is one edit, and reading a result field that does not exist fails to compile.

The client sends payloads as given, so the Daemon's own decoding still reports a bad payload. It checks each result against its Schema but hands on the value as the Daemon sent it, so a result stored by an earlier build replays with every field and needs no migration. The engine keeps its string-keyed handlers underneath, so engine tests register probe modules without the catalogue.

t3code declares its operations in a separate contracts package (`Rpc.make` in `packages/contracts/src/rpc.ts`) and keeps client permissions in a separate list. regent keeps each declaration beside its handler and puts Ben-only on the operation, which replaces the old list of names.

## Amendment: deciders stage their events (#283)

A decider stages its events as it decides (`stage`, in `src/engine/Module.ts`), and a decision returns no events. The engine provides staging for one dispatch. It inserts each staged event and runs its projectors at once, inside the write transaction it already holds, so a read after a stage sees the event. A rejection rolls back everything the command staged. The receipt is reserved before the decider runs, so a command id that another dispatch already committed stages nothing.

Before this, a decider could not read what it had decided, so a caller of the Inbox passed it a description of its own uncommitted state: the deliveries it finished, what it requeued, whether Ben spoke, and which deliveries a Reply covered. That protocol produced #98, #117 and #119, and its stand-in values hid the few arguments that state what a caller wants. The Inbox now takes a named cause, which says what changed for the Thread, and for two causes the Messages a command put back that stay waiting (`holdBack`). A send still hands the Inbox the new Message it routes, because that Message's event records the outcome the routing decides, so it cannot be staged first. The stop and archive cascades read the Requests they have already ended, so they need no list of them either.

Only deciders stage: a command's `decide`, and the functions that decide for it, such as Detach and the stop and archive cascades. Helpers such as the Inbox, the Request lifecycle, and approvals return what they plan, and the caller stages it. A caller can then discard a plan, as recovery drops a Wake-budget hold the Inbox planned when it delivers nothing. `planners` makes the type checker refuse a helper that stages.

t3code's decider also emits events that a later read sees, but it folds the pending events over its projection in memory (`Orchestrator.ts` `getProjectionWithPendingEvents`, commit 73c1866). regent projects them in SQL inside the transaction, because its projections are SQL tables that its deciders already read. A second, in-memory projection would duplicate every projector.

The cost is a read-order hazard. The same read before or after a `stage` answers a different question, and nothing in the types shows which. By convention, a decider first reads the state as the command found it, then stages. The Inbox reads for itself whether a delivery is due: a caller stages what it decided, then reports a cause, and reads neither the open turn nor what is under way on the Inbox's behalf (#627). A read that must stay ahead of a later stage carries a comment that says why, as turnStarted's Wake spend does. Each intent has a test that fails if the intent is removed, because a misplaced read changes delivery without any error.
