/**
 * The Daemon ends when its database writer worker dies, instead of running on with every
 * write failing. Kept apart because it records worker threads to kill the writer.
 */
import type * as NodeWorkerThreads from "node:worker_threads";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";

const writers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      const data = args[1]?.workerData as { requireWal?: boolean; frames?: number } | undefined;
      if (data !== undefined && data.requireWal === false && data.frames === undefined)
        writers.push(this);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

describe("Daemon database writer", () => {
  it.live("ends the Daemon, naming the cause, when the writer worker dies", () =>
    Effect.gen(function* () {
      const daemon = yield* bootDaemon({ stateDir: yield* tempStateDir });
      const client = yield* connect(daemon.socketPath);
      expect(yield* client.call({ type: "status" })).toMatchObject({ type: "status" });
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
          yield* client.call({ type: "stop" });
          yield* daemon.untilStop;
        }),
      );
      // A clean close leaves a Daemon that can start again on the same directory.
      const again = yield* bootDaemon({ stateDir });
      const client = yield* connect(again.socketPath);
      expect(yield* client.call({ type: "status" })).toMatchObject({ type: "status" });
    }).pipe(Effect.scoped),
  );
});
