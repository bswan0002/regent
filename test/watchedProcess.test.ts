/**
 * The watched-process module that every Harness process runs under, against real small shell
 * children. These run on the live clock: they spawn real processes.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Spawns the holder process and checks the cleanup directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import { spawnWatched, type WatchedProcess } from "../src/headless/watchedProcess.ts";
import { isAlive } from "./cliProcess.ts";
import { tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";

const TEST_PATH = process.env["PATH"] ?? "";

/** Whether any process is left in the group, such as its watcher. */
const groupAlive = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/** Waits up to 10 s for something a real process outside this test holds to be gone. */
const awaitGone = (what: string, alive: () => boolean) =>
  waitOutsideDaemon(`${what} is gone`, () => !alive(), { timeoutMs: 10_000 });

/** Starts `script` under `sh`, and waits for its first line of output, which says it is ready. */
const start = (script: string, grace: Duration.Input, cleanupDirectory?: string) =>
  Effect.gen(function* () {
    const cwd = yield* tempStateDir;
    const watched = yield* spawnWatched({
      name: "regent-test",
      command: "/bin/sh",
      args: ["-c", script],
      cwd,
      env: { PATH: TEST_PATH },
      grace,
      cleanupDirectory,
    });
    yield* watched.stdout.pipe(Stream.decodeText(), Stream.take(1), Stream.runDrain);
    return watched;
  });

/** Runs terminate, and reports whether it returned within `bound`. */
const terminateWithin = (watched: WatchedProcess, bound: Duration.Input) =>
  Effect.gen(function* () {
    // Joined, not timed out directly: terminate is uninterruptible.
    const fiber = yield* Effect.forkChild(watched.terminate);
    return Option.isSome(yield* Fiber.join(fiber).pipe(Effect.timeoutOption(bound)));
  });

describe("a watched process", () => {
  it.live("stops a child that exits on TERM as soon as it exits, with no KILL", () =>
    Effect.gen(function* () {
      // A grace far longer than the bound: waiting it out, as pi's stop did, fails the bound.
      const watched = yield* start(
        "trap 'exit 0' TERM; echo ready; while :; do sleep 0.05; done",
        "20 seconds",
      );
      expect(yield* terminateWithin(watched, "5 seconds")).toBe(true);
      expect(yield* watched.exited).toEqual({ code: 0, signal: null });
      yield* awaitGone("the process group", () => groupAlive(watched.pid));
    }).pipe(Effect.scoped),
  );

  it.live("kills a child that ignores TERM once the grace is over", () =>
    Effect.gen(function* () {
      const watched = yield* start(
        "trap '' TERM; echo ready; while :; do sleep 0.05; done",
        "200 millis",
      );
      yield* watched.terminate;
      expect(yield* watched.exited).toEqual({ code: null, signal: "SIGKILL" });
      yield* awaitGone("the process group", () => groupAlive(watched.pid));
    }).pipe(Effect.scoped),
  );

  it.live("cleans up after a child that exits by itself, and terminate then signals nothing", () =>
    Effect.gen(function* () {
      const directory = yield* tempStateDir;
      const watched = yield* start("echo ready; cat >/dev/null", "20 seconds", directory);
      // The child exits when its stdin ends.
      watched.child.stdin?.end();
      expect(yield* watched.exited).toEqual({ code: 0, signal: null });
      expect(NodeFS.existsSync(directory)).toBe(false);
      yield* awaitGone("the process group", () => groupAlive(watched.pid));

      const kill = vi.spyOn(process, "kill");
      const childKill = vi.spyOn(watched.child, "kill");
      try {
        expect(yield* terminateWithin(watched, "5 seconds")).toBe(true);
        expect(kill).not.toHaveBeenCalled();
        expect(childKill).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
        childKill.mockRestore();
      }
    }).pipe(Effect.scoped),
  );

  it.live("can be terminated twice at once", () =>
    Effect.gen(function* () {
      const watched = yield* start(
        "trap 'exit 0' TERM; echo ready; while :; do sleep 0.05; done",
        "20 seconds",
      );
      yield* Effect.all([watched.terminate, watched.terminate], { concurrency: "unbounded" });
      yield* watched.terminate;
      expect(yield* watched.exited).toEqual({ code: 0, signal: null });
    }).pipe(Effect.scoped),
  );

  it.live("is stopped, and its cleanup directory removed, when the Daemon dies", () =>
    Effect.gen(function* () {
      const directory = yield* tempStateDir;
      const holder = NodeChildProcess.spawn(
        process.execPath,
        [NodePath.join(import.meta.dirname, "fixtures", "hold-watched.ts"), directory],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const pid = yield* Effect.promise(
        () =>
          new Promise<number>((resolve) =>
            holder.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
          ),
      );
      expect(isAlive(pid)).toBe(true);

      holder.kill("SIGKILL");

      yield* awaitGone("the watched process", () => isAlive(pid));
      yield* awaitGone("its cleanup directory", () => NodeFS.existsSync(directory));
    }).pipe(Effect.scoped),
  );
});
