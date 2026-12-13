/**
 * `regent tui` leaves the terminal as it found it (#163): mouse reporting off, its keyboard
 * protocol dropped (#872) and the alternate screen left, however it ends.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the TUI in a process of its own and signals it.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { MOUSE_OFF, MOUSE_ON } from "../src/tui/mouse.ts";
import { waitOutsideDaemon } from "./realWait.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "fixtures", "full-screen-tui.ts");
const ALTERNATE_ON = "\u001B[?1049h";
const ALTERNATE_OFF = "\u001B[?1049l";
const KITTY_ON = "\u001B[>1u";
const KITTY_OFF = "\u001B[<u";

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
  it.effect("repaints unchanged rows when a narrower terminal wraps the old frame", () =>
    Effect.gen(function* () {
      const run = yield* startTui;
      const connecting = "Connecting to the Daemon…";
      yield* waitOutsideDaemon(
        "the TUI process fills its original 40 columns",
        () => run.output.includes(MOUSE_ON) && run.output.includes(connecting),
        { timeoutMs: 15_000 },
      );
      const start = run.output.length;
      run.child.stdin.write("columns 32\n");
      const resized = () => NodeUtil.stripVTControlCharacters(run.output.slice(start));
      yield* waitOutsideDaemon("the 32-column footer", () => resized().includes("p scope  q quit"));
      // Ink can render the old 40-cell rules on the narrower terminal before
      // useWindowSize commits. They wrap, so skipping unchanged rows leaves
      // rule fragments in place of the connection status or approval details.
      expect(resized()).toMatch(/(?:^|[^─])─{32}\r?\n +◌ Connecting to the Daemon…/);
      type(run, "q");
      yield* waitOutsideDaemon("the resized TUI exits", () => run.closed, { timeoutMs: 15_000 });
    }).pipe(Effect.scoped),
  );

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
        () =>
          run.output.includes(MOUSE_ON) &&
          run.output.includes(KITTY_ON) &&
          run.output.includes("Connecting to the Daemon…"),
        { timeoutMs: 15_000 },
      );
      // The terminal's answer arrives before Ink first reads a key. It is never echoed.
      expect(run.output).not.toContain("^[[?0u");
      expect(run.output.indexOf(ALTERNATE_ON)).toBeLessThan(run.output.indexOf(MOUSE_ON));
      end(run);
      yield* waitOutsideDaemon("the TUI process exits", () => run.closed, { timeoutMs: 15_000 });
      const after = run.output.slice(run.output.lastIndexOf(MOUSE_ON));
      expect(after, run.errors).toContain(MOUSE_OFF);
      expect(after, run.errors).toContain(KITTY_OFF);
      expect(after, run.errors).toContain(ALTERNATE_OFF);
    }).pipe(Effect.scoped),
  );
});
