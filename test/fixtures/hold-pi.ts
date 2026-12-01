/**
 * Plays a Daemon that starts a Headless pi process and is then killed: it starts the fake pi
 * through the real pi Driver, prints pi's pid, and waits. The watchdog test SIGKILLs it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Resolves the fake pi script next to this one, before any Effect runs.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { makePiDriver } from "../../src/pi/PiDriver.ts";

const driver = makePiDriver({ command: NodePath.join(import.meta.dirname, "fake-pi.ts") });

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const process_ = yield* driver.start({
        threadId: "watchdog",
        cwd: process.cwd(),
        model: "fake/model",
        permissionMode: "auto",
        sessionRef: undefined,
        mustResume: false,
        launchArgs: [],
        env: process.env as Record<string, string>,
      });
      process.stdout.write(`${process_.pid}\n`);
      return yield* Effect.never;
    }),
  ),
);
