/**
 * `regent tui` (#54): the live, read-only fleet tree (`src/tui/App.ts`), connected to the Daemon
 * only through its socket. With `--json` it prints the `fleet` stream's first snapshot instead,
 * as every command supports `--json`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Names this checkout's CLI script for the Peek split.
import * as NodePath from "node:path";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { render } from "ink";
import { createElement } from "react";
import { makeRexLayout } from "../attach/Layout.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { defaultConfigDir } from "../config/Config.ts";
import { defaultStateDir, REGENT_ROOT, statePaths } from "../paths.ts";
import { Fleet } from "../threads/operations.ts";
import { App } from "../tui/App.ts";
import { connectionFeed } from "../tui/feed.ts";
import { peekInRex } from "../tui/peek.ts";
import { jsonFlag, printJson } from "./output.ts";
import { cliConnectOptions } from "./shellIdentity.ts";

/**
 * This regent, as the Peek split runs it. Rex starts a split's command in a login shell's
 * environment, not this one's, so the state and config directories are passed on: Peek must
 * reach this TUI's Daemon, not start one of its own.
 */
const regentCommand = (env: NodeJS.ProcessEnv) => [
  "/usr/bin/env",
  `REGENT_STATE_DIR=${defaultStateDir(env)}`,
  `REGENT_CONFIG_DIR=${defaultConfigDir(env)}`,
  process.execPath,
  NodePath.join(REGENT_ROOT, "bin", "regent.ts"),
];

/** The Rex block this shell runs in, which the Peek split goes beside. */
const rexBlock = (env: NodeJS.ProcessEnv) => env["REX_BLOCK"];

/** The app's clock, for ages: React renders outside any Effect runtime. */
// @effect-diagnostics-next-line globalDate:off -- Called by React to age rows, outside any Effect runtime.
const wallClock = () => Date.now();

export const tuiCommand = Command.make("tui", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Show a live tree of every Project's Threads, Children under their Parent, with the Requests they serve and the open Attention count. Read-only. Enter opens Peek in a Rex split beside it.",
  ),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      const daemon = yield* connectOrStart(
        statePaths(defaultStateDir()),
        cliConnectOptions(process.env),
      );
      if (json) {
        const first = yield* daemon.subscribe(Fleet, {}).pipe(Stream.runHead);
        return yield* printJson(first._tag === "Some" ? first.value : null);
      }
      const peek = peekInRex({
        rex: makeRexLayout(),
        anchor: rexBlock(process.env),
        regent: regentCommand(process.env),
        cwd: process.cwd(),
      });
      const instance = render(
        createElement(App, {
          feed: connectionFeed(daemon.subscribe),
          peek,
          now: wallClock,
        }),
      );
      yield* Effect.promise(() => instance.waitUntilExit());
    }).pipe(Effect.scoped),
  ),
);
