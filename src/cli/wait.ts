/**
 * `regent wait` (#387): blocks a script until a Request, or every Request in a batch, has ended,
 * printing each ending as the daemon's `request.wait` stream brings it. Requests are durable, so a
 * daemon restart doesn't end the wait: it reconnects, without starting a daemon, and reads a fresh
 * snapshot.
 *
 * Prior art, t3code at commit 73c1866: `waitForRun` (`apps/server/src/cli/thread.ts:690-770`)
 * blocks on one run with the `t3_thread_wait` tool in 15-second slices, reading the thread between
 * slices to exit 2 when the run needs a person. Deviations:
 * - regent waits on a Request, which always ends (replied, failed, or cancelled), not a run.
 * - A daemon stream brings each ending (`request.wait`), so nothing is read between slices.
 * - A question or approval mid-wait doesn't end it: it is an attention item, and the Request still
 *   ends. Exit 2 is the timeout, which a script sets for itself.
 */
import { Argument, Command, Flag } from "effect/cli";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as DaemonClient from "../client/DaemonClient.ts";
import { type RequestView, RequestWait } from "../requests/operations.ts";
import { CliHost } from "./CliHost.ts";
import { followDaemon, Resubscribe, streamLine } from "./follow.ts";
import { ExitCode, jsonFlag, jsonLine, printJson } from "./output.ts";
import { partyNamer } from "./shellIdentity.ts";

const WAIT_TIMEOUT_EXIT_CODE = 2;

class InvalidTimeout extends Schema.TaggedError<InvalidTimeout>()("InvalidTimeout", {
  value: Schema.String,
}) {
  override get message(): string {
    return `--timeout ${this.value} is not a duration. Give a number and a unit (ms, s, m, or h), such as 30s or 5m.`;
  }
}

const UNITS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/** `500ms`, `30s`, `5m`, or `1h`. */
const parseTimeout = (value: string) => {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value.trim());
  return match === null
    ? Effect.fail(new InvalidTimeout({ value }))
    : Effect.succeed(Duration.millis(Number(match[1]) * UNITS[match[2]!]!));
};

/** One ending as text: the Reply on the lines after, or why it failed or was cancelled. */
const formatEnding = (request: RequestView, party: (id: string) => string): string => {
  const head = `Request ${request.id} to ${request.responder}`;
  const by = request.endedBy === null ? "" : `, by ${party(request.endedBy)}`;
  switch (request.state) {
    case "replied":
      return `${head} replied:\n${request.outcome ?? ""}`;
    case "failed":
      return `${head} failed${by}: ${request.outcome ?? ""}`;
    case "cancelled":
      return `${head} was cancelled${by}: ${request.outcome ?? ""}`;
    case "open":
      return `${head} is open.`;
  }
};

const waitCommand = Command.make("wait", {
  id: Argument.String("id").pipe(
    Argument.withDescription(
      "A Request id, or a batch id to wait for every Request in it, as `regent create` prints them.",
    ),
  ),
  timeout: Flag.String("timeout").pipe(
    Flag.withDescription(
      "Give up after this long, such as 30s, 5m, or 1h, and exit 2 after listing the Requests still open. Without it, waits until they end.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Wait until a Request ends, or every Request in a batch, printing each ending as it arrives: the Reply, or why it failed or was cancelled. Exits 0 once all have ended, whatever the outcome, and 2 on --timeout. A daemon restart does not end the wait. With --json, prints each ended Request as one JSON object per line. An agent may run it too, though its own Replies already arrive as Messages that wake it.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { env, resume } = yield* CliHost;
      const saved = resume?.command === "wait" ? resume : undefined;
      const timeout = Option.isSome(flags.timeout)
        ? { value: flags.timeout.value, duration: yield* parseTimeout(flags.timeout.value) }
        : undefined;
      const party = partyNamer(env);
      const deadline =
        timeout === undefined
          ? null
          : (saved?.deadline ??
            (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout.duration));
      let waited: ReadonlyArray<string> = saved?.open ?? [flags.id];
      const printed = new Set(saved?.printed);
      let snapshots = saved?.snapshots ?? 0;
      const stillOpen = () => waited.filter((id) => !printed.has(id));
      const checkpoint = (line?: string) =>
        streamLine(line, {
          command: "wait",
          deadline,
          open: stillOpen(),
          printed: [...printed],
          snapshots,
        });

      const print = (request: RequestView) =>
        Effect.suspend(() => {
          if (request.state === "open" || printed.has(request.id)) return Effect.void;
          printed.add(request.id);
          return checkpoint(flags.json ? jsonLine(request) : formatEnding(request, party));
        });

      const follow = (daemon: DaemonClient.DaemonClient) =>
        daemon.subscribe(RequestWait, { requestId: flags.id }).pipe(
          Stream.runForEach((event) => {
            if (event.type === "dropped") return Effect.fail(new Resubscribe());
            if (event.type === "ended") return print(event.request);
            return Effect.gen(function* () {
              waited = event.requests.map((request) => request.id);
              snapshots++;
              yield* Effect.forEach(event.requests, print, { discard: true });
              yield* checkpoint();
              const open = stillOpen();
              if (flags.json || open.length === 0) return;
              const what =
                open.length === 1
                  ? `Request ${open[0]}`
                  : `${open.length} Requests: ${open.join(", ")}`;
              yield* Console.error(
                `${snapshots === 1 ? "Waiting" : "Still waiting"} for ${what}. Ctrl-C stops.`,
              );
            });
          }),
          // The daemon ends the stream once all have ended; any other end is a daemon going away.
          Effect.andThen(
            Effect.suspend(() =>
              snapshots === 0 || stillOpen().length > 0
                ? Effect.fail(new Resubscribe())
                : Effect.void,
            ),
          ),
        );

      yield* checkpoint();
      const wait = followDaemon(follow);

      if (timeout === undefined || deadline === null) return yield* wait;
      const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
      const ended = yield* Effect.timeoutOption(wait, Duration.millis(remaining));
      if (Option.isSome(ended)) return;
      // Before the first snapshot, only the id given is known to be open.
      const open = stillOpen();
      yield* flags.json
        ? printJson({ timedOut: true, open })
        : Console.log(`Timed out after ${timeout.value}; still open: ${open.join(", ")}.`);
      return yield* new ExitCode({ code: WAIT_TIMEOUT_EXIT_CODE });
    }),
  ),
);

export const waitCommands = [waitCommand] as const;
