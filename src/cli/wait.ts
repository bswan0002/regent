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
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as DaemonClient from "../client/DaemonClient.ts";
import { type RequestView, RequestWait } from "../requests/operations.ts";
import { CliHost, daemonClient } from "./CliHost.ts";
import { ExitCode, jsonFlag, printJson } from "./output.ts";
import {
  AgentShellRefused,
  cliConnectOptions,
  partyNamer,
  shellIdentity,
} from "./shellIdentity.ts";

const WAIT_TIMEOUT_EXIT_CODE = 2;
/** How long a lost daemon may take to listen again, as long as a start may take (migrations). */
const RECONNECT_WITHIN = Duration.seconds(30);
const RECONNECT_EVERY = Duration.millis(100);

const IN_AGENT_SHELL =
  "This shell belongs to a Regent Thread, which does not wait on its Requests: each one's Reply, or why it failed, arrives as a Message that wakes you once your turn ends. End your turn instead of blocking your shell.";

class InvalidTimeout extends Schema.TaggedError<InvalidTimeout>()("InvalidTimeout", {
  value: Schema.String,
}) {
  override get message(): string {
    return `--timeout ${this.value} is not a duration. Give a number and a unit (ms, s, m, or h), such as 30s or 5m.`;
  }
}

/** The daemon closed the stream with a marker for events it dropped: read a fresh snapshot. */
class Resubscribe extends Schema.TaggedError<Resubscribe>()("Resubscribe", {}) {}

class DaemonGone extends Schema.TaggedError<DaemonGone>()("DaemonGone", {
  detail: Schema.String,
}) {
  override get message(): string {
    return `The connection to the Regent daemon closed, and it did not listen again within ${Duration.format(RECONNECT_WITHIN)}: ${this.detail}`;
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
      "A Request id, or a batch id to wait for every Request in it, as `regent delegate` prints them.",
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
    "Wait until a Request ends, or every Request in a batch, printing each ending as it arrives: the Reply, or why it failed or was cancelled. Exits 0 once all have ended, whatever the outcome, and 2 on --timeout. A daemon restart does not end the wait. With --json, prints each ended Request as one JSON object per line. Refused in an agent's shell, whose Replies arrive as Messages.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { env, paths } = yield* CliHost;
      const identity = shellIdentity(env);
      if (identity.kind === "agent")
        return yield* new AgentShellRefused({ reason: IN_AGENT_SHELL });
      if (identity.kind === "refused") {
        return yield* new AgentShellRefused({ reason: identity.reason });
      }
      const timeout = Option.isSome(flags.timeout)
        ? { value: flags.timeout.value, duration: yield* parseTimeout(flags.timeout.value) }
        : undefined;
      const party = partyNamer(env);
      /** Every Request waited on, from the latest snapshot, in the order they were sent. */
      let waited: ReadonlyArray<RequestView> = [];
      const printed = new Set<string>();
      let snapshots = 0;

      const print = (request: RequestView) =>
        Effect.suspend(() => {
          if (request.state === "open" || printed.has(request.id)) return Effect.void;
          printed.add(request.id);
          return flags.json ? printJson(request) : Console.log(formatEnding(request, party));
        });
      const stillOpen = () => waited.filter((request) => !printed.has(request.id));

      const follow = (daemon: DaemonClient.DaemonClient) =>
        daemon.subscribe(RequestWait, { requestId: flags.id }).pipe(
          Stream.runForEach((event) => {
            if (event.type === "dropped") return Effect.fail(new Resubscribe());
            if (event.type === "ended") return print(event.request);
            return Effect.gen(function* () {
              waited = event.requests;
              snapshots++;
              yield* Effect.forEach(event.requests, print, { discard: true });
              const open = stillOpen().map((request) => request.id);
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

      // Reconnects only: a daemon stopped meanwhile stays stopped, as `regent daemon stop` meant.
      const reconnect = DaemonClient.connect(paths.socket, cliConnectOptions(env)).pipe(
        Effect.retry({
          while: (error) => error._tag === "DaemonUnreachable",
          schedule: Schedule.spaced(RECONNECT_EVERY).pipe(
            Schedule.upTo({ duration: RECONNECT_WITHIN }),
          ),
        }),
        Effect.catchTags({
          DaemonUnreachable: (error) => Effect.fail(new DaemonGone({ detail: error.message })),
          ConnectionLost: (error) => Effect.fail(new DaemonGone({ detail: error.message })),
        }),
      );
      const lost = (error: { readonly _tag: string }) =>
        error._tag === "ConnectionLost" || error._tag === "Resubscribe";
      // Spaced, so a daemon that keeps ending the stream early is not asked again at once.
      const resumed = Effect.scoped(Effect.flatMap(reconnect, follow)).pipe(
        Effect.retry({ while: lost, schedule: Schedule.spaced(RECONNECT_EVERY) }),
      );
      const wait = Effect.scoped(Effect.flatMap(daemonClient, follow)).pipe(
        Effect.catchTags({ ConnectionLost: () => resumed, Resubscribe: () => resumed }),
      );

      if (timeout === undefined) return yield* wait;
      const ended = yield* Effect.timeoutOption(wait, timeout.duration);
      if (Option.isSome(ended)) return;
      // Before the first snapshot, only the id given is known to be open.
      const open = snapshots === 0 ? [flags.id] : stillOpen().map((request) => request.id);
      yield* flags.json
        ? printJson({ timedOut: true, open })
        : Console.log(`Timed out after ${timeout.value}; still open: ${open.join(", ")}.`);
      return yield* new ExitCode({ code: WAIT_TIMEOUT_EXIT_CODE });
    }),
  ),
);

export const waitCommands = [waitCommand] as const;
