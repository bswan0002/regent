/**
 * The daemon ends when its database writer worker dies, instead of running on with every
 * write failing. Kept apart because it records worker threads to kill the writer.
 */
import type * as NodeWorkerThreads from "node:worker_threads";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { makeProbe, ProbeHistory } from "./probe.ts";

const limits = vi.hoisted((): Array<{ reader: boolean; size: number | undefined }> => []);
const writers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      const data = args[1]?.workerData as { requireWal?: boolean; frames?: number } | undefined;
      if (data !== undefined)
        limits.push({
          reader: data.requireWal === true,
          size: args[1]?.resourceLimits?.maxYoungGenerationSizeMb,
        });
      if (data !== undefined && data.requireWal === false && data.frames === undefined)
        writers.push(this);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

describe("Daemon database writer", () => {
  it.live("shares one small reader across concurrent queries and caps every database worker", () =>
    Effect.gen(function* () {
      limits.length = 0;
      const daemon = yield* bootDaemon({
        stateDir: yield* tempStateDir,
        modules: [makeProbe().module],
      });
      const client = yield* connect(daemon.socketPath);
      yield* Effect.all(
        Array.from({ length: 8 }, () => client.query(ProbeHistory, { threadId: "t-1" })),
        { concurrency: "unbounded" },
      );
      expect(limits.filter((worker) => worker.reader)).toHaveLength(1);
      expect(limits.every((worker) => worker.size === 1)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.live("ends the daemon, naming the cause, when the writer worker dies", () =>
    Effect.gen(function* () {
      const daemon = yield* bootDaemon({ stateDir: yield* tempStateDir });
      const client = yield* connect(daemon.socketPath);
      expect(yield* client.status).toMatchObject({ type: "status" });
      const writer = writers.at(-1);
      expect(writer).toBeDefined();

      yield* Effect.promise(() => writer!.terminate());

      const error = yield* Effect.flip(daemon.untilStop);
      expect(error._tag).toBe("DatabaseWriterExited");
      expect(error.message).toContain("Database writer exited");
    }).pipe(Effect.scoped),
  );

  it.live("runs until stopped when the writer closes as part of shutdown", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const daemon = yield* bootDaemon({ stateDir });
          const client = yield* connect(daemon.socketPath);
          yield* client.stop;
          yield* daemon.untilStop;
        }),
      );
      // A clean close leaves a daemon that can start again on the same directory.
      const again = yield* bootDaemon({ stateDir });
      const client = yield* connect(again.socketPath);
      expect(yield* client.status).toMatchObject({ type: "status" });
    }).pipe(Effect.scoped),
  );
});
