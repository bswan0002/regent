/**
 * OpenCode's evidence for settling a sent delivery (ADR-0017, ADR-0022). OpenCode keeps a
 * session's inbox in its database, and a later execution would read what waits there, so regent
 * first takes its own input back out of the inbox (unread), then reads the session's user
 * messages for the rest (read). A regent prompt carries its ref in `metadata.regent`
 * (`openCodePromptRef`), which both keep. It does both on a server of its own; the Thread's is
 * gone.
 *
 * As Codex's (`../codex/evidence.ts`), which follows t3code's recovery read of a thread's turns.
 * t3code's OpenCode recovery reads `message.list` newest first in pages (`v2/OpenCode2Client.ts`
 * `paginate`, commit 73c1866): the first request carries the query, and each next page only its
 * cursor, which OpenCode otherwise rejects.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { DeliveryVerdict, EvidenceSpec } from "../harness/HarnessDefinition.ts";
import { DriverError } from "../headless/Driver.ts";
import { buildServeArgs } from "./launch.ts";
import {
  field,
  type OpenCodeServerFactory,
  openCodePromptRef,
  regentRef,
  stringField,
} from "./OpenCodeDriver.ts";
import { startOpenCodeServer } from "./server.ts";

/** How long the whole read may take, so a hung server ends in a retry, then unknown. */
const READ_TIMEOUT = Duration.seconds(60);
const PAGE = 200;

const OPERATION = "read OpenCode's inbox and messages";

/** An answer's `data` list. One without it is no evidence, so the read fails for a retry. */
const list = (value: unknown, what: string): Effect.Effect<ReadonlyArray<unknown>, DriverError> => {
  const data = field(value, "data");
  return Array.isArray(data)
    ? Effect.succeed(data)
    : Effect.fail(
        new DriverError({ operation: OPERATION, detail: `OpenCode sent no ${what} list` }),
      );
};

export interface OpenCodeEvidenceOptions {
  /** The `opencode` CLI. */
  readonly command: string;
  /** Starts the server. Defaults to `opencode serve`. */
  readonly server?: OpenCodeServerFactory;
}

const reclaimAndRead = Effect.fn("OpenCodeEvidence.reclaimAndRead")(function* (
  options: OpenCodeEvidenceOptions,
  spec: EvidenceSpec,
) {
  const verdicts = (verdictOf: (ref: string) => DeliveryVerdict) =>
    Object.fromEntries(
      spec.deliveries.map((delivery) => [
        delivery.deliveryId,
        verdictOf(openCodePromptRef(delivery.deliveryId)),
      ]),
    );
  const server = yield* (options.server ?? startOpenCodeServer)({
    command: options.command,
    args: buildServeArgs(spec.launchArgs),
    cwd: spec.cwd,
    env: spec.env,
    config: spec.env["OPENCODE_CONFIG_CONTENT"] ?? "{}",
  });
  const session = `/api/session/${spec.sessionRef}`;
  // No session: it is lost, which the next start replaces.
  const found = yield* server.request("GET", session).pipe(
    Effect.catchIf(
      (error) => error.status === 404,
      () => Effect.undefined,
    ),
  );
  if (found === undefined) return verdicts(() => "lost");

  // Every regent input goes, not only what is asked about: one sent before regent stored its
  // text settles unknown and is resent, so OpenCode must not run it too. OpenCode answers a cancel
  // of an item it already took with success too (2.4.6), so the messages, read after every
  // cancel, decide: an input the model took before its cancel is there.
  for (const item of yield* list(yield* server.request("GET", `${session}/inbox`), "inbox")) {
    const id = stringField(item, "id");
    if (regentRef(item) === undefined || id === undefined) continue;
    yield* server.request("DELETE", `${session}/inbox/${id}`);
  }

  const read = new Set<string>();
  let query = `type=user&limit=${PAGE}`;
  while (true) {
    const page = yield* server.request("GET", `${session}/message?${query}`);
    const messages = yield* list(page, "message");
    for (const message of messages) {
      const ref = regentRef(message);
      if (ref !== undefined) read.add(ref);
    }
    const next = stringField(field(page, "cursor"), "next");
    if (next === undefined || messages.length === 0) break;
    query = `cursor=${encodeURIComponent(next)}`;
  }
  return verdicts((ref) => (read.has(ref) ? "read" : "unread"));
});

/**
 * The OpenCode registry entry's evidence reader. A server that can't be reached, or answers
 * nothing in time, fails for the settle to retry.
 */
export const openCodeEvidence =
  (options: OpenCodeEvidenceOptions) =>
  (spec: EvidenceSpec): Effect.Effect<Readonly<Record<string, DeliveryVerdict>>, DriverError> =>
    reclaimAndRead(options, spec).pipe(
      Effect.scoped,
      Effect.mapError((error) => new DriverError({ operation: OPERATION, detail: error.message })),
      Effect.timeoutOrElse({
        duration: READ_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new DriverError({
              operation: OPERATION,
              detail: `the server gave no answer in ${Duration.format(READ_TIMEOUT)}`,
            }),
          ),
      }),
    );
