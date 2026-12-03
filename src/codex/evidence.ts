/**
 * Codex's evidence for settling a sent delivery (#416, ADR-0017), from its own app-server. Codex
 * keeps queued input on disk and may run it later, so the queue is read as well as the turns.
 *
 * The reader starts an app-server of its own and never resumes the thread: a resumed app-server
 * starts a leftover queued prompt by itself, at once (#408). On the bare app-server it:
 * 1. deletes each of regent's prompts still in `thread/queue/list`: one deleted is unread;
 * 2. reads the thread's turns (`thread/read` with turns): a prompt whose `clientUserMessageId`
 *    a turn's user message carries was read.
 * A prompt in neither was unread, since nothing is left that could run it, unless the turns
 * can't show it: a delete that lost its race, a turn whose items Codex didn't load, or a Codex
 * that writes no `clientId`. Those are unknown.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { DeliveryVerdict, EvidenceSpec } from "../harness/HarnessDefinition.ts";
import { DriverError } from "../headless/Driver.ts";
import { BUILD_VERSION } from "../protocol.ts";
import * as CodexError from "./appServer/errors.ts";
import { startAppServer } from "./appServer/transport.ts";
import {
  type AppServerFactory,
  codexPromptId,
  isRegentPrompt,
  isThreadMissing,
} from "./CodexDriver.ts";
import { buildAppServerArgs } from "./launch.ts";

/** How long the whole read may take, so a hung app-server ends in a retry, then unknown. */
const READ_TIMEOUT = Duration.seconds(60);

const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? (value as Record<string, unknown>)[key] : undefined;
const arrayField = (value: unknown, key: string): ReadonlyArray<unknown> => {
  const found = field(value, key);
  return Array.isArray(found) ? found : [];
};
const stringField = (value: unknown, key: string): string | undefined => {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
};

/** What the turns show: the refs their user messages carry, and whether a missing ref proves anything. */
const turnsOf = (read: unknown) => {
  const refs = new Set<string>();
  let complete = true;
  for (const turn of arrayField(field(read, "thread"), "turns")) {
    const view = stringField(turn, "itemsView");
    if (view !== undefined && view !== "full") complete = false;
    for (const item of arrayField(turn, "items")) {
      if (stringField(item, "type") !== "userMessage") continue;
      // A Codex that predates `clientId` leaves the key out; one with no client sends null.
      if (!Predicate.isObject(item) || !("clientId" in item)) complete = false;
      const clientId = stringField(item, "clientId");
      if (clientId !== undefined) refs.add(clientId);
    }
  }
  return { refs, complete };
};

export interface CodexEvidenceOptions {
  /** The `codex` CLI. */
  readonly command: string;
  /** Starts the app-server. Defaults to `codex app-server` on a unix socket. */
  readonly appServer?: AppServerFactory;
}

/** The verdicts, from a bare app-server's queue and turns. */
const readThread = Effect.fn("CodexEvidence.readThread")(function* (
  options: CodexEvidenceOptions,
  spec: EvidenceSpec,
) {
  const threadId = spec.sessionRef;
  const server = yield* (options.appServer ?? startAppServer)({
    command: options.command,
    args: buildAppServerArgs(spec.launchArgs),
    cwd: spec.cwd,
    env: spec.env,
    // Nothing runs on an app-server with no thread resumed, so nothing asks.
    onRequest: (request) => CodexError.CodexAppServerRequestError.methodNotFound(request.method),
    onNotification: () => Effect.void,
  });
  yield* server.request("initialize", {
    clientInfo: { name: "regent", title: "regent", version: BUILD_VERSION },
    capabilities: { experimentalApi: true },
  });
  yield* server.notify("initialized");

  const queued: Array<{ readonly id: string; readonly ref: string }> = [];
  let cursor: string | undefined;
  do {
    const page = yield* server.request("thread/queue/list", {
      threadId,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const entry of arrayField(page, "data")) {
      const id = stringField(entry, "id");
      const ref = stringField(entry, "clientUserMessageId");
      if (id !== undefined && ref !== undefined) queued.push({ id, ref });
    }
    cursor = stringField(page, "nextCursor");
  } while (cursor !== undefined);

  // Every regent prompt goes, not only those asked about: one sent before regent stored its
  // text settles unknown and is resent, so Codex must not run it too.
  const deleted = new Set<string>();
  const raced = new Set<string>();
  for (const entry of queued) {
    if (!isRegentPrompt(entry.ref)) continue;
    const answer = yield* server.request("thread/queue/delete", {
      threadId,
      queuedSubmissionId: entry.id,
    });
    (field(answer, "deleted") === true ? deleted : raced).add(entry.ref);
  }

  const turns = turnsOf(yield* server.request("thread/read", { threadId, includeTurns: true }));
  const verdictOf = (ref: string): DeliveryVerdict => {
    if (turns.refs.has(ref)) return "read";
    if (deleted.has(ref)) return "unread";
    return turns.complete && !raced.has(ref) ? "unread" : "unknown";
  };
  return Object.fromEntries(
    spec.deliveries.map((delivery) => [
      delivery.deliveryId,
      verdictOf(codexPromptId(delivery.deliveryId)),
    ]),
  );
});

/**
 * The Codex registry entry's evidence reader. A thread Codex has no rollout for is a lost
 * session; an app-server that can't be reached, or answers nothing in time, fails for a retry.
 */
export const codexEvidence =
  (options: CodexEvidenceOptions) =>
  (spec: EvidenceSpec): Effect.Effect<Readonly<Record<string, DeliveryVerdict>>, DriverError> =>
    readThread(options, spec).pipe(
      Effect.scoped,
      Effect.catch((error) =>
        isThreadMissing(error)
          ? Effect.succeed(
              Object.fromEntries(
                spec.deliveries.map((delivery) => [delivery.deliveryId, "lost" as const]),
              ),
            )
          : Effect.fail(
              new DriverError({ operation: "read Codex's queue and turns", detail: error.message }),
            ),
      ),
      Effect.timeoutOrElse({
        duration: READ_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new DriverError({
              operation: "read Codex's queue and turns",
              detail: `the app-server gave no answer in ${Duration.format(READ_TIMEOUT)}`,
            }),
          ),
      }),
    );
