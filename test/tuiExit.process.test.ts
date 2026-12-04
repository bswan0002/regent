/**
 * `regent tui` leaves the terminal as it found it (#163): mouse reporting off and the alternate
 * screen left, however it ends.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the TUI in a process of its own and signals it.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { MOUSE_OFF, MOUSE_ON } from "../src/tui/mouse.ts";
import { waitOutsideDaemon } from "./realWait.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "fixtures", "full-screen-tui.ts");
const ALTERNATE_ON = "\u001B[?1049h";
const ALTERNATE_OFF = "\u001B[?1049l";

/** The TUI in its own process, until the scope closes. */
const startTui = Effect.acquireRelease(
  Effect.sync(() => {
    const child = NodeChildProcess.spawn(process.execPath, [SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const run = { child, output: "", errors: "", closed: false };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (run.output += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (run.errors += chunk));
    child.on("close", () => (run.closed = true));
    return run;
  }),
  (run) =>
    Effect.sync(() => {
      if (!run.closed) run.child.kill("SIGKILL");
    }),
);

type TuiRun = Effect.Success<typeof startTui>;

/** Types keys into the TUI's terminal. */
const type = (run: TuiRun, keys: string) => run.child.stdin.write(`${JSON.stringify(keys)}\n`);

describe("regent tui's terminal", () => {
  it.effect.each([
    ["q", (run: TuiRun) => type(run, "q")],
    ["Esc", (run: TuiRun) => type(run, "\u001B")],
    ["Ctrl-C", (run: TuiRun) => type(run, "\u0003")],
    ["SIGTERM", (run: TuiRun) => run.child.kill("SIGTERM")],
    ["SIGHUP", (run: TuiRun) => run.child.kill("SIGHUP")],
    ["an uncaught error", (run: TuiRun) => run.child.stdin.write("crash\n")],
  ] as const)("is restored when the TUI ends on %s", ([, end]) =>
    Effect.gen(function* () {
      const run = yield* startTui;
      yield* waitOutsideDaemon(
        "the TUI process turns mouse reporting on and renders",
        () => run.output.includes(MOUSE_ON) && run.output.includes("Connecting to the Daemon…"),
        { timeoutMs: 15_000 },
      );
      expect(run.output.indexOf(ALTERNATE_ON)).toBeLessThan(run.output.indexOf(MOUSE_ON));
      end(run);
      yield* waitOutsideDaemon("the TUI process exits", () => run.closed, { timeoutMs: 15_000 });
      const after = run.output.slice(run.output.lastIndexOf(MOUSE_ON));
      expect(after, run.errors).toContain(MOUSE_OFF);
      expect(after, run.errors).toContain(ALTERNATE_OFF);
    }).pipe(Effect.scoped),
  );
});
