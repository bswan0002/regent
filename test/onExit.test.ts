/**
 * A live suite's temp folders go when its test process is killed before its cleanup runs (#498):
 * stopped `vp run test:live` runs left their projects in `~/Dev`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs a child process that makes a real folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { waitOutsideDaemon } from "./realWait.ts";

const HELPER = NodePath.resolve(import.meta.dirname, "onExit.ts");

/** Marks a folder for removal on exit, says so, and waits to be killed. */
const MARKER = `
import { removeOnExit } from ${JSON.stringify(HELPER)};
removeOnExit(process.argv[1]);
process.stdout.write("marked\\n");
setInterval(() => {}, 60_000);
`;

describe("removeOnExit", () => {
  it.live("removes the folder when its process is killed in its own process group", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgl-reap-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      NodeFS.writeFileSync(NodePath.join(dir, "file"), "x");
      // Its own group, as a stopped run's workers are: the group kill must not reach the reaper.
      const marker = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", MARKER, dir], {
            detached: true,
            stdio: ["ignore", "pipe", "inherit"],
          }),
        ),
        // On a failure, the marker this test spawned, by its pid.
        (marker) =>
          Effect.sync(() => {
            if (marker.exitCode === null && marker.signalCode === null) marker.kill("SIGKILL");
          }),
      );
      let out = "";
      marker.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
      });
      yield* waitOutsideDaemon("the marker process marks its folder", () => out.includes("marked"));

      process.kill(-marker.pid!, "SIGKILL");
      yield* waitOutsideDaemon(
        "the reaper removes the killed process's folder",
        () => !NodeFS.existsSync(dir),
        { timeoutMs: 10_000 },
      );
    }).pipe(Effect.scoped),
  );
});
