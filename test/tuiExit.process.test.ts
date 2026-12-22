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
import type * as Scope from "effect/Scope";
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

/**
 * The TUI rendered with the Kitty keyboard protocol on, so its end has the protocol to drop.
 * Ink gives the terminal's answer 200 ms, counted from before its first render, and a busy machine
 * can take longer to render (#919). A start whose probe timed out is killed and started again.
 */
const startKittyTui = (attempts = 5): Effect.Effect<TuiRun, never, Scope.Scope> =>
  Effect.gen(function* () {
    const run = yield* startTui;
    yield* waitOutsideDaemon(
      "the TUI process turns mouse reporting on, renders, and reads the Kitty probe's answer",
      () =>
        run.output.includes(MOUSE_ON) &&
        run.output.includes("Connecting to the Daemon…") &&
        /^kitty (?:on|timed out)$/m.test(run.errors),
      { timeoutMs: 15_000 },
    );
    if (run.errors.includes("kitty on")) return run;
    run.child.kill("SIGKILL");
    if (attempts <= 1) {
      return yield* Effect.die(new Error("Ink's Kitty probe timed out on every start"));
    }
    return yield* startKittyTui(attempts - 1);
  });

/** Types keys into the TUI's terminal. */
const type = (run: TuiRun, keys: string) => run.child.stdin.write(`${JSON.stringify(keys)}\n`);

describe("regent tui's terminal", () => {
  it.effect("repaints even unchanged rows in one synchronized frame on shrink", () =>
    Effect.gen(function* () {
      const run = yield* startTui;
      const connecting = "Connecting to the Daemon…";
      yield* waitOutsideDaemon(
        "the TUI process fills its original 40 columns",
        () =>
          run.output.includes(MOUSE_ON) &&
          run.output.includes(connecting) &&
          run.output.includes("\u001B[?2026l", run.output.indexOf(connecting)),
        { timeoutMs: 15_000 },
      );
      const start = run.output.length;
      run.child.stdin.write("columns 32\n");
      const resized = () => NodeUtil.stripVTControlCharacters(run.output.slice(start));
      yield* waitOutsideDaemon(
        "the 32-column frame",
        () =>
          /(?:^|[^─])─{32}\r?\n +◌ Connecting to the Daemon…/.test(resized()) &&
          run.output.endsWith("\u001B[?2026l"),
      );
      // A standalone erase exposes a blank pane. Even inside a synchronized
      // update, painting the old width first exposes wrapped rows on unzoom.
      const paint = run.output.slice(start);
      expect(paint.startsWith("\u001B[?2026h")).toBe(true);
      expect(paint.match(/\u001B\[\?2026h/g)).toHaveLength(1);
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
      const run = yield* startKittyTui();
      expect(run.output).toContain(KITTY_ON);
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
