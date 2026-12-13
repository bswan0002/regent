/**
 * `regent tui` in a process of its own, as `tuiExit.process.test.ts` runs it: the real app and
 * `runFullScreen` under `NodeRuntime.runMain`, as the CLI runs them, on a terminal that writes to
 * stdout. No daemon: the fleet never loads. Lines on stdin are `columns N` for a width change,
 * `crash` for an uncaught error, or a JSON string the terminal types.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Plays a terminal on this process's stdout.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Effect from "effect/Effect";
import { createElement } from "react";
import { App } from "../../src/tui/App.ts";
import { runFullScreen } from "../../src/tui/screen.ts";
import { NO_INBOX } from "../tuiSample.ts";

/** A terminal's stdin for Ink, as `ink-testing-library` fakes it. */
class TerminalInput extends NodeEvents.EventEmitter {
  readonly isTTY = true;
  private data: string | null = null;
  write(data: string) {
    this.data = data;
    this.emit("readable");
    this.emit("data", data);
  }
  read() {
    const { data } = this;
    this.data = null;
    return data;
  }
  setEncoding() {}
  raw = false;
  setRawMode(raw: boolean) {
    this.raw = raw;
  }
  resume() {}
  pause() {}
  ref() {}
  unref() {}
}

const input = new TerminalInput();

const terminal = Object.assign(
  new NodeStream.Writable({
    write: (chunk: Buffer, _encoding, done) => {
      NodeFS.writeSync(1, chunk);
      // It answers for the Kitty keyboard protocol at once, and echoes input until raw mode.
      if (chunk.includes("\u001B[?u")) {
        if (!input.raw) NodeFS.writeSync(1, "^[[?0u");
        setImmediate(() => input.write("\u001B[?0u"));
      }
      done();
    },
  }),
  { isTTY: true, columns: 40, rows: 10 },
);

process.stdin.setEncoding("utf8").on("data", (lines: string) => {
  for (const line of lines.split("\n").filter((line) => line !== "")) {
    if (line.startsWith("columns ")) {
      terminal.columns = Number(line.slice("columns ".length));
      terminal.emit("resize");
      continue;
    }
    if (line !== "crash") {
      input.write(JSON.parse(line) as string);
      continue;
    }
    setImmediate(() => {
      throw new Error("An uncaught error in the TUI.");
    });
  }
});

NodeRuntime.runMain(
  runFullScreen(
    createElement(App, {
      feed: { follow: () => ({ stop: () => {}, retry: () => {} }) },
      attach: () => new Promise<never>(() => {}),
      archive: () => new Promise<never>(() => {}),
      layouts: () => [],
      peek: () => new Promise<never>(() => {}),
      settle: () => new Promise<never>(() => {}),
      unsettle: () => new Promise<never>(() => {}),
      cancelWait: () => new Promise<never>(() => {}),
      refreshPullRequests: () => new Promise<never>(() => {}),
      inbox: NO_INBOX,
      home: "alpha",
      all: false,
      now: () => 0,
      refreshMs: 0,
    }),
    {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: terminal as unknown as NodeJS.WriteStream,
      exitOnCtrlC: true,
      patchConsole: false,
      // Ink is not interactive when it sees CI in the environment, and then skips the alternate screen.
      interactive: true,
    },
  ).pipe(
    // The fixture's own stdin would otherwise keep the process running after the TUI quits.
    Effect.ensuring(Effect.sync(() => process.stdin.destroy())),
  ),
);
