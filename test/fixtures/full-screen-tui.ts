/**
 * `regent tui` in a process of its own, as `tuiExit.process.test.ts` runs it: the real app and
 * `runFullScreen` under `NodeRuntime.runMain`, as the CLI runs them, on a terminal that writes to
 * stdout. No Daemon: the fleet never loads. A line `crash` on stdin throws an uncaught error.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Plays a terminal on this process's stdout.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { createElement } from "react";
import { App } from "../../src/tui/App.ts";
import { runFullScreen } from "../../src/tui/screen.ts";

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
  setRawMode() {}
  resume() {}
  pause() {}
  ref() {}
  unref() {}
}

const terminal = Object.assign(
  new NodeStream.Writable({
    write: (chunk: Buffer, _encoding, done) => {
      NodeFS.writeSync(1, chunk);
      done();
    },
  }),
  { isTTY: true, columns: 40, rows: 10 },
);

process.stdin.setEncoding("utf8").on("data", (line: string) => {
  if (line.trim() === "crash") {
    setImmediate(() => {
      throw new Error("An uncaught error in the TUI.");
    });
  }
});

NodeRuntime.runMain(
  runFullScreen(
    createElement(App, {
      feed: { follow: () => () => {} },
      attach: () => new Promise<never>(() => {}),
      peek: () => new Promise<never>(() => {}),
      home: "alpha",
      all: false,
      now: () => 0,
      refreshMs: 0,
    }),
    {
      stdin: new TerminalInput() as unknown as NodeJS.ReadStream,
      stdout: terminal as unknown as NodeJS.WriteStream,
      exitOnCtrlC: true,
      patchConsole: false,
    },
  ),
);
