/**
 * One client on one connection to a benchmark's Daemon, started by `run.py`. It prints JSON:
 * sequential reads (`thread list` of the seeded Threads) and writes (renames, each a durable
 * commit), as calls a second and latency percentiles. The client always runs on Node, so only the
 * Daemon differs between variants.
 *   node bench/bun-aot/load.ts <socket> <seconds>
 */
// @effect-diagnostics globalConsole:off -- Prints the measurements.
// @effect-diagnostics globalTimers:off -- A benchmark's clock.
import * as Effect from "effect/Effect";
import * as DaemonClient from "../../src/client/DaemonClient.ts";
import { ThreadList, ThreadRename } from "../../src/threads/operations.ts";

const [socket, seconds] = process.argv.slice(2);
const span = Number(seconds) * 1000;

const summary = (times: Array<number>, elapsed: number) => {
  times.sort((a, b) => a - b);
  const at = (share: number) => times[Math.floor((times.length - 1) * share)];
  return {
    calls: times.length,
    per_s: (times.length * 1000) / elapsed,
    p50: at(0.5),
    p99: at(0.99),
  };
};

const measure = Effect.fn("load.measure")(function* <E>(
  call: (n: number) => Effect.Effect<unknown, E>,
) {
  const times: Array<number> = [];
  const start = performance.now();
  for (let n = 0; performance.now() - start < span; n++) {
    const before = performance.now();
    yield* call(n);
    times.push(performance.now() - before);
  }
  return summary(times, performance.now() - start);
});

const program = Effect.gen(function* () {
  const daemon = yield* DaemonClient.connect(socket!, { client: "cli" });
  const read = () => daemon.query(ThreadList, { all: true, archived: false });
  const { threads } = yield* read();
  const thread = threads[0]!;
  // The first second warms the Daemon, as a Daemon that has served commands is.
  const warm = performance.now();
  while (performance.now() - warm < 1000) yield* read();
  const list = yield* measure(read);
  const rename = yield* measure((n) =>
    daemon.dispatch(
      ThreadRename,
      { name: n % 2 === 0 ? `${thread.name}-x` : thread.name },
      { threadId: thread.id },
    ),
  );
  yield* daemon.dispatch(ThreadRename, { name: `${thread.name}-end` }, { threadId: thread.id });
  yield* daemon.dispatch(ThreadRename, { name: thread.name }, { threadId: thread.id });
  return { threads: threads.length, list, rename };
});

console.log(JSON.stringify(await Effect.runPromise(Effect.scoped(program))));
