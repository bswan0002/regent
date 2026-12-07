/**
 * `regent daemon stop`'s and `restart`'s report of Threads whose sent deliveries did not settle
 * (#384). cliDaemon.test.ts stops a real daemon with nothing in flight; this covers the report.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as TestConsole from "effect/testing/TestConsole";
import { reportRestart, reportStop } from "../src/cli/main.ts";
import type { RestartOutcome } from "../src/client/restartDaemon.ts";
import type { StopOutcome } from "../src/client/stopDaemon.ts";

const captured = <E>(report: Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    const console = yield* TestConsole.make;
    yield* report.pipe(Effect.provideService(Console.Console, console));
    return (yield* console.logLines).join("\n");
  });
const printed = (outcome: StopOutcome, json: boolean) => captured(reportStop(outcome, json));
const printedRestart = (outcome: RestartOutcome, json: boolean) =>
  captured(reportRestart(outcome, json));

const unsettled: StopOutcome = {
  _tag: "Stopped",
  pid: 4242,
  killed: false,
  unsettled: ["alpha:reviewer", "beta:builder"],
};

describe("regent daemon stop's report", () => {
  it.effect("names each unsettled Thread, then the stop", () =>
    Effect.gen(function* () {
      expect(yield* printed(unsettled, false)).toBe(
        [
          "unsettled: alpha:reviewer",
          "unsettled: beta:builder",
          "Regent daemon stopped (pid 4242).",
        ].join("\n"),
      );
    }),
  );

  it.effect("lists them in its JSON", () =>
    Effect.gen(function* () {
      expect(JSON.parse(yield* printed(unsettled, true))).toEqual({
        stopped: true,
        pid: 4242,
        via: "request",
        unsettled: ["alpha:reviewer", "beta:builder"],
      });
    }),
  );
});

describe("regent daemon restart's report", () => {
  const restarted: RestartOutcome = {
    _tag: "Restarted",
    plan: {
      daemon: { pid: 4242, protocol: 4, build: "old" },
      turns: 0,
      continued: [],
      approvals: [],
      attached: [],
      background: 0,
    },
    to: { pid: 4343, protocol: 4, build: "new" },
    unsettled: ["alpha:reviewer"],
    stuck: [],
  };

  it.effect("names each unsettled Thread before the restart", () =>
    Effect.gen(function* () {
      const lines = (yield* printedRestart(restarted, false)).split("\n");
      expect(lines[0]).toBe("unsettled: alpha:reviewer");
      expect(lines[1]).toMatch(/^Regent daemon restarted: pid 4343/);
    }),
  );

  it.effect("lists them in its JSON", () =>
    Effect.gen(function* () {
      expect(JSON.parse(yield* printedRestart(restarted, true))).toMatchObject({
        restarted: true,
        unsettled: ["alpha:reviewer"],
      });
    }),
  );

  it.effect(
    "names each attached Thread it left a delivery stuck on, and how to free it (#553)",
    () =>
      Effect.gen(function* () {
        const stuck: RestartOutcome = {
          ...restarted,
          unsettled: [],
          stuck: [{ thread: "regent:lead", message: "message-1", reason: "no-turn" }],
        };
        expect((yield* printedRestart(stuck, false)).split("\n")).toEqual([
          "Regent daemon restarted: pid 4343, version new.",
          "stuck: regent:lead: Message message-1 is still delivering, with no turn running to read it, and holds the Messages behind it.",
          "Run `regent daemon restart` again, which frees a stuck delivery (#553).",
        ]);
        expect(JSON.parse(yield* printedRestart(stuck, true))).toMatchObject({
          stuck: [{ thread: "regent:lead", message: "message-1" }],
        });
      }),
  );
});
