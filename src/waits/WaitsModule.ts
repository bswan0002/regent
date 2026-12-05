/**
 * Waits (#710): a command regent runs for a Thread until it exits; its end wakes the Thread with a
 * Message that spends no Wake budget, as a Reply spends none. The spawn effect starts the command
 * (replay-safe: a recorded pid is watched, never started again), then forks the watch in the
 * daemon's scope rather than holding one of the outbox worker's few slots for hours.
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
import * as Duration from "effect/Duration";
import * as Schedule from "effect/Schedule";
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
import type { EffectStatus } from "../engine/Outbox.ts";
import { hookEnv } from "../env.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as Inbox from "../headless/inbox.ts";
import { isLive, readThread } from "../threads/row.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  WAIT_CANCEL,
  WAIT_START,
  WaitCancel,
  WaitStart,
} from "./operations.ts";
import { type WaitEnd, type WaitRunner, waitFiles } from "./WaitRunner.ts";
import {
  cancelWaitEffect,
  commandOf,
  endingText,
  WAIT_CANCEL_EFFECT,
  WAIT_ID_PREFIX,
  WaitEnded,
  WaitEnding,
  WaitKilling,
  type WaitRow,
  WaitSpawned,
  WaitStarted,
  waitById,
  waitQueueOf,
  waitSenderOf,
} from "./waits.ts";

const WAIT_SPAWN_EFFECT = "wait.spawn";
/** A wait's timeout (#715): a durable outbox timer, so it survives a daemon restart. */
const WAIT_TIMEOUT_EFFECT = "wait.timeout";
const WAIT_SPAWNED = "wait.spawned";
const WAIT_END = "wait.end";
const WAIT_KILLING = "wait.killing";
const SPAWN_PREFIX = "wait-spawn:";
const spawnEffectId = (waitId: string) => `${SPAWN_PREFIX}${waitId}`;

const WaitSpawnedCommand = commandOperation(WAIT_SPAWNED, {
  payload: WaitSpawned.payload,
  result: NoResult,
});

const WaitEndCommand = commandOperation(WAIT_END, {
  payload: Schema.Struct({
    waitId: Schema.String,
    ending: WaitEnding,
    tail: Schema.String,
    /** The watch heard the command end. Once a kill has begun, the kill's end wins (#731). */
    fromWatch: Schema.optionalKey(Schema.Boolean),
  }),
  result: NoResult,
});

const WaitKillingCommand = commandOperation(WAIT_KILLING, {
  payload: WaitKilling.payload,
  result: NoResult,
});

/** The ending a wait's recorded kill intent holds (#731), or undefined before a kill begins. */
const killEndingOf = (row: WaitRow): typeof WaitEnding.Type | undefined =>
  row.kill_ending === null ? undefined : (JSON.parse(row.kill_ending) as typeof WaitEnding.Type);

/** What `regent_wait` tells the agent to do next. */
const START_NEXT =
  "Do not wait or poll. Continue what you can, and end your turn when nothing is left: a Message wakes you when the command ends.";

const REPORT_RETRY = Duration.seconds(5);

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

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

  /**
   * Records the end, retrying until it commits. `by` names who ended it, so the watch's report
   * and a kill's never share a command id: the later one is ignored, not a conflict.
   */
  const record = (row: WaitRow, end: WaitEnd, by: "watch" | "kill") =>
    engine
      .dispatch({
        commandId: `wait-end:${by}:${row.wait_id}`,
        type: WAIT_END,
        threadId: row.thread_id,
        payload: {
          waitId: row.wait_id,
          ending: end.ending,
          tail: end.tail,
          ...(by === "watch" ? { fromWatch: true } : {}),
        },
      })
      .pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("Could not record a wait's end; retrying", {
            waitId: row.wait_id,
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.retry({
          schedule: Schedule.spaced(REPORT_RETRY),
          while: (error) => error._tag !== "CommandRejected",
        }),
        Effect.catchCause((cause) =>
          Effect.logError("A wait's end was refused", {
            waitId: row.wait_id,
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.asVoid,
      );

  /** The watch's report of the command's end. A kill begun since takes precedence (`WAIT_END`). */
  const report = (row: WaitRow) => (end: WaitEnd) => record(row, end, "watch");

  /**
   * Ends a wait by killing its whole process group, found by the pid its start captured, then
   * records how. One step for every end Regent forces: the timeout (#715) and a cancel (#716).
   * It records the kill's intent before it signals (#731): the command's death the watch hears
   * then ends nothing, and a daemon that stops mid-kill replays this effect, which kills again,
   * SIGKILL for what ignored the SIGTERM, and ends the wait as the first kill meant to.
   * A wait not yet spawned has nothing to kill, and its spawn finds it ended.
   */
  const endByKilling = Effect.fn("WaitsModule.endByKilling")(function* (
    row: WaitRow,
    ending: typeof WaitEnding.Type,
  ) {
    yield* engine.dispatch({
      commandId: `wait-killing:${row.wait_id}`,
      type: WAIT_KILLING,
      threadId: row.thread_id,
      payload: { waitId: row.wait_id, ending },
    });
    const killingRow = yield* waitById(sql, row.wait_id);
    if (killingRow === undefined || killingRow.ended_at !== null) return;
    // The first kill's reason, should a timeout and a cancel both begin one.
    const intended = killEndingOf(killingRow) ?? ending;
    const killed =
      killingRow.pid === null
        ? { tail: "" }
        : yield* options.runner.kill({
            waitId: killingRow.wait_id,
            pid: killingRow.pid,
            dir: killingRow.dir,
          });
    // It exited before the kill, as while the daemon was down: that is how it ended.
    const ended: typeof WaitEnding.Type =
      killed.exitCode === undefined ? intended : { kind: "exited", code: killed.exitCode };
    yield* record(killingRow, { ending: ended, tail: killed.tail }, "kill");
  });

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
    if (row.pid !== null) return yield* watch(row, row.pid);
    // Archived before its command started: the archive's cancel, queued behind, ends it unstarted.
    if (!isLive(yield* readThread(sql, row.thread_id))) return;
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

  const timeout = Effect.fn("WaitsModule.timeout")(function* (waitId: string, timeoutMs: number) {
    const row = yield* waitById(sql, waitId);
    if (row === undefined || row.ended_at !== null) return;
    // Its spawn never recorded a process (it gave up): there is nothing to kill.
    if (row.pid === null) {
      return yield* record(
        row,
        { ending: { kind: "lost", detail: "Regent never started its command." }, tail: "" },
        "kill",
      );
    }
    yield* endByKilling(row, { kind: "timed-out", timeoutMs });
  });

  const cancel = Effect.fn("WaitsModule.cancel")(function* (waitId: string, why: string) {
    const row = yield* waitById(sql, waitId);
    if (row === undefined || row.ended_at !== null) return;
    yield* endByKilling(row, { kind: "cancelled", why });
  });

  /**
   * At daemon start (#717), takes up each pending wait again without starting its command: a
   * wait with a pid is watched, and the watch reads its status file or polls the pid. A wait
   * whose spawn is still in the outbox is left to the spawn's replay. One with neither ends lost.
   */
  const recover = Effect.gen(function* () {
    const rows = yield* sql<WaitRow & { readonly spawn_status: EffectStatus | null }>`
      SELECT waits.*, effect_outbox.status AS spawn_status
      FROM waits
      LEFT JOIN effect_outbox ON effect_outbox.effect_id = ${SPAWN_PREFIX} || waits.wait_id
      WHERE waits.ended_at IS NULL
    `;
    for (const row of rows) {
      if (row.pid !== null) yield* watch(row, row.pid);
      else if (row.spawn_status !== "pending" && row.spawn_status !== "running") {
        yield* report(row)({
          ending: { kind: "lost", detail: "Regent lost it before it recorded its process." },
          tail: "",
        }).pipe(Effect.forkIn(scope));
      }
    }
  }).pipe(Effect.orDie);

  return {
    name: "waits",
    recover,
    commands: {
      [WAIT_START]: command(WaitStart, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const asker = yield* authenticateAgent(sql, payload.from);
          if (threadId === undefined || asker.thread_id !== threadId) {
            return yield* reject("An agent starts a wait from its own Thread.");
          }
          const [program] = payload.command;
          if (
            program === undefined ||
            program.trim() === "" ||
            payload.command.some((arg) => arg.includes("\0"))
          ) {
            return yield* reject(
              'regent_wait needs `command`, an argv array of strings without NUL bytes whose first item is the program, such as ["gh", "pr", "checks", "12", "--watch"].',
            );
          }
          const thread = yield* readThread(sql, threadId);
          if (!isLive(thread)) return yield* reject("The Thread is archived.");
          const waitId = `${WAIT_ID_PREFIX}${SecureRandom.uuidV4Unsafe()}`;
          const timeoutMs = payload.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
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
                id: spawnEffectId(waitId),
                type: WAIT_SPAWN_EFFECT,
                threadId: waitQueueOf(threadId),
                payload: { waitId },
              },
              {
                id: `wait-timeout:${waitId}`,
                type: WAIT_TIMEOUT_EFFECT,
                threadId: waitQueueOf(threadId),
                payload: { waitId, timeoutMs },
                delayMs: timeoutMs,
              },
            ],
            result: { waitId, logPath: files.log, next: START_NEXT },
          };
        }),
      ),
      [WAIT_CANCEL]: command(WaitCancel, ({ payload }) =>
        Effect.gen(function* () {
          const row = yield* waitById(sql, payload.waitId);
          if (payload.from !== undefined) {
            const asker = yield* authenticateAgent(sql, payload.from);
            // Another Thread's wait reads as no wait at all.
            if (row === undefined || row.thread_id !== asker.thread_id) {
              return yield* reject(
                `${payload.waitId} is not one of your waits. regent_cancel cancels only waits your own regent_wait started.`,
              );
            }
          } else if (row === undefined) {
            return yield* reject(`No wait has id ${payload.waitId}.`);
          }
          if (row.ended_at !== null) {
            return { result: { waitId: row.wait_id, status: "already ended" as const } };
          }
          const why = payload.from === undefined ? "the human cancelled it" : "you cancelled it";
          return {
            effects: [cancelWaitEffect(row, why)],
            result: { waitId: row.wait_id, status: "cancelling" as const },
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
      [WAIT_KILLING]: command(WaitKillingCommand, ({ payload }) =>
        Effect.gen(function* () {
          const row = yield* waitById(sql, payload.waitId);
          if (row === undefined || row.ended_at !== null || row.kill_ending !== null) return {};
          yield* stage([newEvent(WaitKilling, payload)]);
          return {};
        }),
      ),
      [WAIT_END]: command(WaitEndCommand, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const row = yield* waitById(sql, payload.waitId);
          if (row === undefined || row.ended_at !== null) return {};
          // Regent is killing it: the kill records how it ended, not the watch that heard it die.
          if (payload.fromWatch === true && row.kill_ending !== null) return {};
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
      projector(WaitKilling, (event) => {
        const p = event.payload;
        return sql`
          UPDATE waits SET kill_ending = ${JSON.stringify(p.ending)}
          WHERE wait_id = ${p.waitId} AND kill_ending IS NULL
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
      // Replay-safe, as the timeout: on the wait's queue, so it runs after the spawn, never during.
      [WAIT_CANCEL_EFFECT]: effect(Schema.Struct({ waitId: Schema.String, why: Schema.String }), {
        processBound: false,
        execute: ({ payload }) => cancel(payload.waitId, payload.why),
      }),
      // Replay-safe: an ended wait is left be, and a kill of a group already gone is a no-op.
      [WAIT_TIMEOUT_EFFECT]: effect(
        Schema.Struct({ waitId: Schema.String, timeoutMs: Schema.Number }),
        {
          processBound: false,
          execute: ({ payload }) => timeout(payload.waitId, payload.timeoutMs),
        },
      ),
    },
  };
});
