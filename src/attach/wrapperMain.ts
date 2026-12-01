/**
 * The attached-run wrapper's process entry (`wrapper.ts`). A Layout runs it in the Rex block as
 * `node wrapperMain.ts <launch file>`.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { runWrapper } from "./wrapper.ts";

// Closing the Rex block hangs up the terminal. The TUI exits on it; the wrapper must outlive the
// TUI to report its exit. The TUI reads Ctrl+C from the terminal itself.
process.on("SIGHUP", () => {});
process.on("SIGINT", () => {});

const block = process.env["REX_BLOCK"];

const program = Effect.gen(function* () {
  const launchFile = process.argv[2];
  if (launchFile === undefined) {
    process.stderr.write("usage: wrapperMain.ts <launch file>\n");
    process.exitCode = 2;
    return;
  }
  const exit = yield* runWrapper(launchFile, block);
  process.exitCode = exit.code ?? 1;
}).pipe(
  Effect.catch((error) =>
    Effect.sync(() => {
      // The block may already be gone; nothing reads stderr then.
      try {
        process.stderr.write(`regent: ${error.message}\n`);
      } catch {
        // The terminal is closed.
      }
      process.exitCode = 1;
    }),
  ),
  Effect.provide(NodeServices.layer),
);

NodeRuntime.runMain(program);
