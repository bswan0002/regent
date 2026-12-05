/**
 * Waits (#710): a command regent runs for a Thread until it exits, so the Thread can end its turn
 * rather than block on it. Its end wakes the Thread with a Message.
 *
 * - Start. `regent_wait` dispatches `wait.start` as its Thread, which records the wait and
 *   enqueues `wait.spawn`. The call returns the wait id at once.
 * - Spawn. The effect starts the command through the runner (`WaitRunner.ts`), records the pid the
 *   start captured (`wait.spawned`), and forks a watch of it in the daemon's scope. A start is
 *   idempotent per wait, so a replayed spawn effect never runs the command twice. The watch runs
 *   outside the outbox: the worker's few slots are not held for hours.
 * - End. The watch reports how the command ended (`wait.end`). Under the Thread's lock, that
 *   records the end and composes the return Message: the wait id, the command, its exit status,
 *   how long it ran, the end of its log, and the log's path. It wakes an idle Thread, is not
 *   quiet, and spends no Wake budget, as a Reply spends none: the Thread asked for it. Waits that
 *   end close together share a wake through the inbox's ordinary batching.
 *
 * A wait belongs to its Thread, not to a Request. Its files live under the daemon's state
 * directory, in `waits/<wait id>/`.
 *
 * Prior art: t3code's `t3_background_wait` (`apps/server/src/mcp/toolkits/orchestrator/tools.ts:149-171`)
 * marks provider work already running as holding a thread's completion; regent runs the command
 * itself, so the wait works on every harness and outlives the harness process. Worktrunk's
 * background hooks (a process group of their own, output to a log) are the precedent for the spawn.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Places each wait's directory under the state directory.
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { authenticateAgent } from "../adapters/agentIdentity.ts";
import { newEvent } from "../engine/Event.ts";
import {
  command,
  CommandRejected,
  DaemonEngine,
  DaemonSocketPath,
  effect,
  type ModuleFactory,
  projector,
  stage,
} from "../engine/Module.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { hookEnv } from "../env.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as Inbox from "../headless/inbox.ts";
import { isLive, readThread } from "../threads/row.ts";
import { WAIT_START, WaitStart } from "./operations.ts";
import { type WaitEnd, type WaitRunner, waitFiles } from "./WaitRunner.ts";
import {
  commandOf,
  endingText,
  WaitEnded,
  WaitEnding,
  type WaitRow,
  WaitSpawned,
  WaitStarted,
  waitById,
  waitSenderOf,
} from "./waits.ts";

const WAIT_SPAWN_EFFECT = "wait.spawn";
const WAIT_SPAWNED = "wait.spawned";
const WAIT_END = "wait.end";

const WaitSpawnedCommand = commandOperation(WAIT_SPAWNED, {
  payload: WaitSpawned.payload,
  result: NoResult,
});

const WaitEndCommand = commandOperation(WAIT_END, {
  payload: Schema.Struct({ waitId: Schema.String, ending: WaitEnding, tail: Schema.String }),
  result: NoResult,
});

/** What `regent_wait` tells the agent to do next. */
const START_NEXT =
  "Do not wait or poll. Continue what you can, and end your turn when nothing is left: a Message wakes you when the command ends.";

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/** One queue per Thread for its spawns, apart from its own effects. */
const queueOf = (threadId: string) => `waits:${threadId}`;

export interface WaitsModuleOptions {
  readonly configDir: string;
  readonly harnesses: HarnessRegistry;
  readonly runner: WaitRunner;
}

export const makeWaitsModule: (options: WaitsModuleOptions) => ModuleFactory = Effect.fn(
  "WaitsModule.makeWaitsModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const stateDir = NodePath.dirname(yield* DaemonSocketPath);
  const scope = yield* Effect.scope;
  const inbox = Inbox.make(sql, options.configDir, options.harnesses);
  /** The waits this daemon watches now, so a replayed spawn does not watch one twice. */
  const watching = new Set<string>();

  const report = (row: WaitRow) => (end: WaitEnd) =>
    engine
      .dispatch({
        commandId: `wait-end:${row.wait_id}`,
        type: WAIT_END,
        threadId: row.thread_id,
        payload: { waitId: row.wait_id, ending: end.ending, tail: end.tail },
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record a wait's end", {
            waitId: row.wait_id,
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.asVoid,
      );

  /** Watches the wait's command in the daemon's scope, once per daemon. */
  const watch = (row: WaitRow, pid: number) =>
    Effect.suspend(() => {
      if (watching.has(row.wait_id)) return Effect.void;
      watching.add(row.wait_id);
      return options.runner
        .watch({ waitId: row.wait_id, pid, dir: row.dir }, report(row))
        .pipe(
          Effect.ensuring(Effect.sync(() => watching.delete(row.wait_id))),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
    });

  const spawn = Effect.fn("WaitsModule.spawn")(function* (waitId: string) {
    const row = yield* waitById(sql, waitId);
    if (row === undefined || row.ended_at !== null) return;
    const started = yield* options.runner
      .start({
        waitId,
        argv: commandOf(row),
        cwd: row.cwd,
        // The daemon's env, without an agent's identity: the command acts for no Thread.
        env: hookEnv(process.env, {}),
        dir: row.dir,
      })
      .pipe(Effect.result);
    if (started._tag === "Failure") {
      return {
        type: WAIT_END,
        threadId: row.thread_id,
        payload: {
          waitId,
          ending: { kind: "lost" as const, detail: started.failure.reason },
          tail: "",
        },
      };
    }
    const { pid } = started.success;
    yield* engine.dispatch({
      commandId: `wait-spawned:${waitId}`,
      type: WAIT_SPAWNED,
      threadId: row.thread_id,
      payload: { waitId, pid },
    });
    yield* watch(row, pid);
    return undefined;
  });

  return {
    name: "waits",
    commands: {
      [WAIT_START]: command(WaitStart, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const asker = yield* authenticateAgent(sql, payload.from);
          if (threadId === undefined || asker.thread_id !== threadId) {
            return yield* reject("An agent starts a wait from its own Thread.");
          }
          const [program] = payload.command;
          if (program === undefined || program.trim() === "") {
            return yield* reject(
              'regent_wait needs `command`, an argv array whose first item is the program, such as ["gh", "pr", "checks", "12", "--watch"].',
            );
          }
          const thread = yield* readThread(sql, threadId);
          if (!isLive(thread)) return yield* reject("The Thread is archived.");
          const waitId = `wait-${SecureRandom.uuidV4Unsafe()}`;
          const dir = NodePath.join(stateDir, "waits", waitId);
          const files = waitFiles(dir);
          yield* stage([
            newEvent(WaitStarted, {
              waitId,
              command: payload.command,
              cwd: thread.cwd,
              dir,
              logPath: files.log,
              statusPath: files.status,
            }),
          ]);
          return {
            effects: [
              {
                id: `wait-spawn:${waitId}`,
                type: WAIT_SPAWN_EFFECT,
                threadId: queueOf(threadId),
                payload: { waitId },
              },
            ],
            result: { waitId, logPath: files.log, next: START_NEXT },
          };
        }),
      ),
      [WAIT_SPAWNED]: command(WaitSpawnedCommand, ({ payload }) =>
        Effect.gen(function* () {
          const row = yield* waitById(sql, payload.waitId);
          if (row === undefined || row.pid !== null) return {};
          yield* stage([newEvent(WaitSpawned, payload)]);
          return {};
        }),
      ),
      [WAIT_END]: command(WaitEndCommand, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const row = yield* waitById(sql, payload.waitId);
          if (row === undefined || row.ended_at !== null) return {};
          const ended = newEvent(WaitEnded, { waitId: row.wait_id, ending: payload.ending });
          const thread = yield* readThread(sql, row.thread_id);
          if (!isLive(thread)) {
            yield* stage([ended]);
            return {};
          }
          const sender = waitSenderOf(row.wait_id);
          const queued = yield* inbox.compose(commandId, row.thread_id, {
            messageId: `wait:${row.wait_id}`,
            sender,
            senderName: "regent",
            body: endingText({
              waitId: row.wait_id,
              command: commandOf(row),
              ending: payload.ending,
              durationMs: now - row.started_at,
              tail: payload.tail,
              logPath: row.log_path,
            }),
            // The Thread asked for it, as for a Reply (#44, story 39).
            free: true,
          });
          yield* stage([ended, ...queued.events]);
          return { effects: queued.effects };
        }),
      ),
    },
    projectors: [
      projector(WaitStarted, (event) => {
        const p = event.payload;
        return sql`
          INSERT INTO waits (
            wait_id, thread_id, command_json, cwd, dir, log_path, status_path, started_at
          )
          VALUES (${p.waitId}, ${event.threadId ?? ""}, ${JSON.stringify(p.command)}, ${p.cwd},
            ${p.dir}, ${p.logPath}, ${p.statusPath}, ${event.occurredAt})
        `.pipe(Effect.asVoid);
      }),
      projector(WaitSpawned, (event) => {
        const p = event.payload;
        return sql`
          UPDATE waits SET pid = ${p.pid} WHERE wait_id = ${p.waitId} AND pid IS NULL
        `.pipe(Effect.asVoid);
      }),
      projector(WaitEnded, (event) => {
        const p = event.payload;
        const code = p.ending.kind === "exited" ? p.ending.code : null;
        return sql`
          UPDATE waits SET ended_at = ${event.occurredAt}, ending = ${p.ending.kind},
            exit_code = ${code}
          WHERE wait_id = ${p.waitId} AND ended_at IS NULL
        `.pipe(Effect.asVoid);
      }),
    ],
    effects: {
      // Replay-safe: a start is idempotent per wait, so a replay finds the first start's pid.
      [WAIT_SPAWN_EFFECT]: effect(Schema.Struct({ waitId: Schema.String }), {
        processBound: false,
        execute: ({ payload }) => spawn(payload.waitId),
      }),
    },
  };
});
