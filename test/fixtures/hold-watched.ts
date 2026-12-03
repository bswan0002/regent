/**
 * Plays a Daemon that starts a Harness process and is then killed: it starts, through the
 * watched-process module, a stand-in that ignores its pipes closing as a real Harness does,
 * prints its pid, and waits. The test SIGKILLs this process. argv[2] is the cleanup directory.
 */
import * as Effect from "effect/Effect";
import { spawnWatched } from "../../src/headless/watchedProcess.ts";

const env = { PATH: process.env["PATH"] ?? "" };
const cleanupDirectory = process.argv[2];

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const watched = yield* spawnWatched({
        name: "regent-hold",
        command: "/bin/sh",
        args: ["-c", "trap '' HUP; while :; do sleep 1; done"],
        cwd: process.cwd(),
        env,
        grace: "1 second",
        cleanupDirectory,
      });
      process.stdout.write(`${watched.pid}\n`);
      return yield* Effect.never;
    }),
  ),
);
