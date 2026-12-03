/**
 * Codex's evidence for settling a sent delivery (#416, ADR-0017). Codex keeps queued input on
 * disk and may run it later, so regent takes its prompts back out of the queue (unread) before it
 * reads the turns for them (read). It does both on an app-server of its own that never resumes
 * the thread: a resumed app-server starts a leftover queued prompt by itself, at once (#408).
 * Where the turns can't prove a prompt unread, the verdict is unknown.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { DeliveryVerdict, EvidenceSpec } from "../harness/HarnessDefinition.ts";
import { DriverError } from "../headless/Driver.ts";
import * as CodexError from "./appServer/errors.ts";
import { startAppServer } from "./appServer/transport.ts";
import {
  type AppServerFactory,
  codexPromptId,
  field,
  initializeAppServer,
  isRegentPrompt,
  isThreadMissing,
  stringField,
} from "./CodexDriver.ts";
import { buildAppServerArgs } from "./launch.ts";

/** How long the whole read may take, so a hung app-server ends in a retry, then unknown. */
const READ_TIMEOUT = Duration.seconds(60);

const OPERATION = "read Codex's queue and turns";

const arrayField = (value: unknown, key: string): ReadonlyArray<unknown> => {
  const found = field(value, key);
  return Array.isArray(found) ? found : [];
};

/** The refs the turns' user messages carry, and whether a ref missing from them proves anything. */
const turnRefs = (read: unknown) => {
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

/** Codex has no rollout for the thread, as opposed to not knowing the method. */
const isNoThread = (error: CodexError.CodexAppServerError) =>
  isThreadMissing(error) && error._tag === "CodexAppServerRequestError" && error.code !== -32601;

export interface CodexEvidenceOptions {
  /** The `codex` CLI. */
  readonly command: string;
  /** Starts the app-server. Defaults to `codex app-server` on a unix socket. */
  readonly appServer?: AppServerFactory;
}

/** Takes regent's prompts out of the thread's queue, then reads its turns, for the verdicts. */
const reclaimAndRead = Effect.fn("CodexEvidence.reclaimAndRead")(function* (
  options: CodexEvidenceOptions,
  spec: EvidenceSpec,
) {
  const threadId = spec.sessionRef;
  const verdicts = (verdictOf: (ref: string) => DeliveryVerdict) =>
    Object.fromEntries(
      spec.deliveries.map((delivery) => [
        delivery.deliveryId,
        verdictOf(codexPromptId(delivery.deliveryId)),
      ]),
    );
  const server = yield* (options.appServer ?? startAppServer)({
    command: options.command,
    args: buildAppServerArgs(spec.launchArgs),
    cwd: spec.cwd,
    env: spec.env,
    // Nothing runs on an app-server with no thread resumed, so nothing asks.
    onRequest: (request) => CodexError.CodexAppServerRequestError.methodNotFound(request.method),
    onNotification: () => Effect.void,
  });
  yield* initializeAppServer(server);

  const list = (cursor: string | undefined) =>
    server.request("thread/queue/list", { threadId, ...(cursor === undefined ? {} : { cursor }) });
  // No rollout: the session is lost, which the next start replaces.
  let page = yield* list(undefined).pipe(Effect.catchIf(isNoThread, () => Effect.undefined));
  if (page === undefined) return verdicts(() => "lost");
  const queued: Array<{ readonly id: string; readonly ref: string }> = [];
  while (true) {
    for (const entry of arrayField(page, "data")) {
      const id = stringField(entry, "id");
      const ref = stringField(entry, "clientUserMessageId");
      if (id !== undefined && ref !== undefined) queued.push({ id, ref });
    }
    const cursor = stringField(page, "nextCursor");
    if (cursor === undefined) break;
    page = yield* list(cursor);
  }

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

  const read = yield* server
    .request("thread/read", { threadId, includeTurns: true })
    .pipe(Effect.catchIf(isNoThread, () => Effect.undefined));
  if (read === undefined) return verdicts(() => "lost");
  const turns = turnRefs(read);
  return verdicts((ref) => {
    if (turns.refs.has(ref)) return "read";
    if (deleted.has(ref)) return "unread";
    return turns.complete && !raced.has(ref) ? "unread" : "unknown";
  });
});

/**
 * The Codex registry entry's evidence reader. An app-server that can't be reached, or answers
 * nothing in time, fails for the settle to retry.
 */
export const codexEvidence =
  (options: CodexEvidenceOptions) =>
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
              detail: `the app-server gave no answer in ${Duration.format(READ_TIMEOUT)}`,
            }),
          ),
      }),
    );
