/**
 * `regent tui` on the terminal it is started in, as `tuiEditor.process.test.ts` runs it in a
 * pseudo-terminal: the real app, screen, stdin and editor launch, over a fleet of one Thread. The
 * config directory is its one argument, and the editor is `EDITOR`.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { createElement } from "react";
import { App } from "../../src/tui/App.ts";
import { configFiles } from "../../src/tui/configFiles.ts";
import { runFullScreen } from "../../src/tui/screen.ts";
import { NO_INBOX, thread } from "../tuiSample.ts";

const unused = () => new Promise<never>(() => {});

NodeRuntime.runMain(
  runFullScreen(
    createElement(App, {
      feed: {
        follow: (_archived, { onEvent }) => {
          onEvent({ type: "snapshot", threads: [thread("alpha")], attention: [] });
          return { stop: () => {}, retry: () => {} };
        },
      },
      attach: unused,
      archive: unused,
      layouts: () => [],
      cancelWait: unused,
      refreshPullRequests: unused,
      inbox: NO_INBOX,
      configFiles: configFiles({ configDir: process.argv[2]!, env: process.env }),
      home: "regent",
      all: false,
      now: () => 0,
      refreshMs: 0,
    }),
    // Ink is not interactive when it sees CI in the environment.
    { interactive: true, patchConsole: false },
  ),
);
