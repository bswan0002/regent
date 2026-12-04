/**
 * A live suite's scratch Rex session closes when its test process is killed before its cleanup
 * runs (#358): a stopped `vp run test:live` left one session per suite. Needs a running Rex server,
 * and no harness: `REGENT_LIVE=1 vp test run test/rexScratch.live.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs a child process that opens a real Rex session.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { waitOutsideDaemon } from "./realWait.ts";
import { rex, rexSessionIds } from "./rexScratch.ts";

const LIVE = process.env["REGENT_LIVE"] === "1";

const HELPER = NodePath.resolve(import.meta.dirname, "rexScratch.ts");

/** Opens a scratch session through the helper, prints its id, and waits to be killed. */
const OPENER = `
import { newScratchRexSession } from ${JSON.stringify(HELPER)};
const session = newScratchRexSession(process.argv[1], ["--", "sleep", "600"]);
process.stdout.write(session.id + "\\n");
setInterval(() => {}, 60_000);
`;

describe.skipIf(!LIVE)("a scratch Rex session", () => {
  it.live("closes when its test process is killed in its own process group", () =>
    Effect.gen(function* () {
      const label = `regent-live-reap-${NodeCrypto.randomUUID().slice(0, 8)}`;
      // Its own group, as a stopped run's workers are: the group kill must not reach the reaper.
      const opener = NodeChildProcess.spawn(
        process.execPath,
        ["--input-type=module", "-e", OPENER, label],
        { detached: true, stdio: ["ignore", "pipe", "inherit"] },
      );
      // Signalled once: macOS refuses a group kill (EPERM) once only the dead opener is left in it.
      let killed = false;
      const kill = () => {
        killed = true;
        process.kill(-opener.pid!, "SIGKILL");
      };
      const id = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              let out = "";
              opener.stdout.setEncoding("utf8").on("data", (chunk: string) => {
                out += chunk;
                if (out.includes("\n")) resolve(out.trim());
              });
              opener.on("exit", (code) => reject(new Error(`The opener exited with ${code}`)));
            }),
        ),
        // On a failure, close the session this test opened, by its id.
        (id) =>
          Effect.sync(() => {
            if (!killed) kill();
            if (rexSessionIds().includes(id)) rex("kill", id);
          }),
      );
      expect(rexSessionIds()).toContain(id);

      kill();
      yield* waitOutsideDaemon(
        "the reaper closes the killed process's Rex session",
        () => !rexSessionIds().includes(id),
        { timeoutMs: 10_000 },
      );
    }).pipe(Effect.scoped),
  );
});
