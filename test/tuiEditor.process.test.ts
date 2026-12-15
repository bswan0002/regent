/**
 * A terminal editor started from the TUI, on a real pseudo-terminal: it gets every key and a
 * terminal in its usual modes, and the TUI gets the screen, keyboard and mouse back.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the TUI in a pseudo-terminal of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { MOUSE_OFF, MOUSE_ON } from "../src/tui/mouse.ts";
import { tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "fixtures", "editor-tui.ts");
const ALTERNATE_ON = "\u001B[?1049h";
const ALTERNATE_OFF = "\u001B[?1049l";
const PASTE_ON = "\u001B[?2004h";
const PASTE_OFF = "\u001B[?2004l";
const CTRL_P = "\u0010";

/** Node has no pseudo-terminal of its own, so Python's relays one over pipes. */
const PTY = "import pty, sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)";

const startTui = (editor: string) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const log = (name: string) => NodePath.join(dir, name);
    const program = log("ed");
    NodeFS.writeFileSync(program, `#!/bin/sh\ncd "${dir}"\n${editor}`, { mode: 0o755 });
    const run = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const child = NodeChildProcess.spawn(
          "python3",
          [
            "-c",
            PTY,
            "/bin/sh",
            "-c",
            'stty cols 80 rows 24; exec "$0" "$@"',
            process.execPath,
            SCRIPT,
            NodePath.join(dir, "config"),
          ],
          // CI alone makes Ink think that there is no terminal.
          {
            env: {
              ...process.env,
              CI: "true",
              EDITOR: program,
              VISUAL: "",
              TERM: "xterm-256color",
            },
          },
        );
        const state = {
          child,
          output: "",
          errors: "",
          code: undefined as number | null | undefined,
        };
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (state.output += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (state.errors += chunk));
        child.on("close", (code) => (state.code = code));
        return state;
      }),
      (state) =>
        Effect.sync(() => {
          if (state.code === undefined) state.child.kill("SIGKILL");
        }),
    );
    const type = (keys: string) => Effect.sync(() => run.child.stdin.write(keys));
    const shows = (what: string, from = 0) =>
      waitOutsideDaemon(
        `the terminal shows ${JSON.stringify(what)}`,
        () =>
          run.code !== undefined ||
          NodeUtil.stripVTControlCharacters(run.output.slice(from)).includes(what),
        { timeoutMs: 15_000 },
      ).pipe(Effect.tapDefect(() => Effect.logError(JSON.stringify(run.output), run.errors)));
    yield* shows("ctrl+p commands");
    return {
      run,
      type,
      shows,
      read: (name: string) => NodeFS.readFileSync(log(name), "utf8"),
      /** Finds the command and chooses it. Returns where the output was. */
      edit: Effect.gen(function* () {
        yield* type(CTRL_P);
        yield* shows("esc close");
        yield* type("global config");
        yield* shows("Edit global config");
        const from = run.output.length;
        yield* type("\r");
        return from;
      }),
      quit: Effect.gen(function* () {
        yield* type("q");
        yield* waitOutsideDaemon("the TUI exits", () => run.code !== undefined, {
          timeoutMs: 15_000,
        });
        expect(run.code, run.errors).toBe(0);
      }),
    };
  });

describe("a terminal editor", () => {
  it.effect("has the terminal to itself, and gives it back as it was", () =>
    Effect.gen(function* () {
      const tui = yield* startTui(
        [
          "stty -a > modes",
          "echo EDITOR READY",
          "IFS= read -r one; printf '%s' \"$one\" > first",
          // As a resize does, while the TUI has no screen to draw on.
          "stty cols 60 rows 20",
          "echo EDITOR RESIZED",
          "IFS= read -r two; printf '%s' \"$two\" > second",
          "echo EDITOR DONE",
          "",
        ].join("\n"),
      );
      const from = yield* tui.edit;
      yield* tui.shows("EDITOR READY", from);
      const handedOver = tui.run.output.slice(from, tui.run.output.indexOf("EDITOR READY", from));
      for (const mode of [MOUSE_OFF, PASTE_OFF, ALTERNATE_OFF]) expect(handedOver).toContain(mode);
      // A key that the TUI read would be missing here.
      yield* tui.type("qX first line\n");
      yield* tui.shows("EDITOR RESIZED", from);
      yield* tui.type("second line\n");
      yield* tui.shows("EDITOR DONE", from);
      expect(tui.read("first")).toBe("qX first line");
      expect(tui.read("second")).toBe("second line");
      expect(tui.read("modes")).toMatch(/(?<!-)icanon/);
      expect(tui.read("modes")).toMatch(/(?<!-)\becho\b/);
      const done = tui.run.output.indexOf("EDITOR DONE", from);
      const during = tui.run.output.slice(tui.run.output.indexOf("EDITOR READY", from), done);
      expect(during).not.toContain("\u001B");
      yield* waitOutsideDaemon("the terminal's modes are back", () =>
        [ALTERNATE_ON, PASTE_ON, MOUSE_ON].every((mode) => tui.run.output.includes(mode, done)),
      );
      yield* tui.shows("alpha", done);
      // Keys and the mouse reach the TUI again.
      const back = tui.run.output.length;
      yield* tui.type("?");
      yield* tui.shows("close help", back);
      const help = tui.run.output.length;
      yield* tui.type("?");
      yield* tui.shows("alpha", help);
      const menu = tui.run.output.length;
      yield* tui.type("\u001B[<2;5;3M");
      yield* tui.shows("│ Archive…", menu);
      yield* tui.type("\u001B[<0;50;15M");
      yield* tui.shows("ctrl+p commands", menu);
      yield* tui.quit;
    }).pipe(Effect.scoped),
  );

  it.effect("can be interrupted without ending the TUI, which reports it", () =>
    Effect.gen(function* () {
      const tui = yield* startTui("echo EDITOR READY\nread -r one\n");
      const from = yield* tui.edit;
      yield* tui.shows("EDITOR READY", from);
      yield* tui.type("\u0003");
      yield* tui.shows("ed exited with signal SIGINT.", from);
      yield* tui.quit;
    }).pipe(Effect.scoped),
  );
});
