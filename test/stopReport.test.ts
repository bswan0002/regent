/**
 * `regent daemon stop`'s report of Threads whose sent deliveries did not settle (#384). The CLI
 * tests in cliDaemon.test.ts stop a real Daemon with nothing in flight; this covers the report.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as TestConsole from "effect/testing/TestConsole";
import { reportStop } from "../src/cli/main.ts";
import type { StopOutcome } from "../src/client/stopDaemon.ts";

const printed = (outcome: StopOutcome, json: boolean) =>
  Effect.gen(function* () {
    const console = yield* TestConsole.make;
    yield* reportStop(outcome, json).pipe(Effect.provideService(Console.Console, console));
    return (yield* console.logLines).join("\n");
  });

const notQuiet: StopOutcome = {
  _tag: "Stopped",
  pid: 4242,
  killed: false,
  notQuiet: ["alpha/reviewer", "beta/builder"],
};

describe("regent daemon stop's report", () => {
  it.effect("names each Thread that was not quiet, then the stop", () =>
    Effect.gen(function* () {
      expect(yield* printed(notQuiet, false)).toBe(
        [
          "not quiet: alpha/reviewer",
          "not quiet: beta/builder",
          "regent Daemon stopped (pid 4242).",
        ].join("\n"),
      );
    }),
  );

  it.effect("lists them in its JSON", () =>
    Effect.gen(function* () {
      expect(JSON.parse(yield* printed(notQuiet, true))).toEqual({
        stopped: true,
        pid: 4242,
        via: "request",
        notQuiet: ["alpha/reviewer", "beta/builder"],
      });
    }),
  );
});
