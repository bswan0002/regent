/**
 * `regent tui` (#54, #161): the live fleet tree (`src/tui/App.ts`), connected to the Daemon only
 * through its socket, scoped to the Project of its cwd as the other commands are. With `--json` it
 * prints the scope's part of the `fleet` stream's first snapshot instead, as every command
 * supports `--json`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Names this checkout's CLI script for the Peek split.
import * as NodePath from "node:path";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { render } from "ink";
import { createElement } from "react";
import { makeRexLayout } from "../attach/Layout.ts";
import { ThreadAttach } from "../attach/operations.ts";
import type { DaemonClient } from "../client/DaemonClient.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { defaultConfigDir } from "../config/Config.ts";
import { defaultStateDir, REGENT_ROOT, statePaths } from "../paths.ts";
import { Fleet, ThreadList } from "../threads/operations.ts";
import { App } from "../tui/App.ts";
import { attachFromTui } from "../tui/attach.ts";
import { connectionFeed } from "../tui/feed.ts";
import { applyFleetEvent, attentionIn, emptyFleet } from "../tui/fleetModel.ts";
import { peekInRex } from "../tui/peek.ts";
import { jsonFlag, printJson } from "./output.ts";
import { AgentShellRefused, benOnly, cliConnectOptions } from "./shellIdentity.ts";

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

/** The Rex block this shell runs in: the Origin of its Attaches, and where Peek goes beside. */
const rexBlock = (env: NodeJS.ProcessEnv) => env["REX_BLOCK"] || undefined;

/**
 * The TUI's own Project: `--project`, checked by the Daemon, or the one whose directory holds the
 * cwd, resolved as `regent list` resolves it. Null outside any Project.
 */
const homeProject = (daemon: DaemonClient, project: Option.Option<string>) =>
  daemon
    .query(ThreadList, {
      cwd: process.cwd(),
      ...Option.match(project, { onNone: () => ({}), onSome: (name) => ({ project: name }) }),
    })
    .pipe(Effect.map((list) => list.project));

/** The app's clock, for ages: React renders outside any Effect runtime. */
// @effect-diagnostics-next-line globalDate:off -- Called by React to age rows, outside any Effect runtime.
const wallClock = () => Date.now();

export const tuiCommand = Command.make("tui", {
  project: Flag.String("project").pipe(
    Flag.withDescription(
      "Show this Project. Defaults to the Project whose directory holds this one, or every Project outside any.",
    ),
    Flag.optional,
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription(
      "Start with every Project shown. p switches back to this one. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a live tree of the Project's Threads, Children under their Parent, with the Requests they serve and the open Attention count. A pane narrower than 60 columns gets one line per Thread. Enter opens the selected Thread through its Layout, v opens Peek in a Rex split beside it, and p switches between this Project and every Project. It changes nothing else.",
  ),
  Command.withHandler(({ project, all, json }) =>
    Effect.gen(function* () {
      // Enter Attaches as Ben, so only Ben's shell may run it.
      const refused = json ? undefined : benOnly(process.env, "open Threads from regent tui");
      if (refused !== undefined) return yield* new AgentShellRefused({ reason: refused });
      const daemon = yield* connectOrStart(
        statePaths(defaultStateDir()),
        cliConnectOptions(process.env),
      );
      const home = yield* homeProject(daemon, project);
      if (json) {
        const first = yield* daemon.subscribe(Fleet, {}).pipe(Stream.runHead);
        if (first._tag === "None") return yield* printJson(null);
        const shown = all ? null : home;
        const fleet = applyFleetEvent(emptyFleet, first.value);
        return yield* printJson({
          project: shown,
          threads: fleet.threads.filter((thread) => shown === null || thread.project === shown),
          attention: attentionIn(fleet, shown),
        });
      }
      const block = rexBlock(process.env);
      const peek = peekInRex({
        rex: makeRexLayout(),
        anchor: block,
        regent: regentCommand(process.env),
        cwd: process.cwd(),
      });
      const attach = attachFromTui({
        dispatch: (threadId, payload) => daemon.dispatch(ThreadAttach, payload, { threadId }),
        origin: block,
      });
      const instance = render(
        createElement(App, {
          feed: connectionFeed(daemon.subscribe),
          attach,
          peek,
          home,
          all,
          now: wallClock,
        }),
      );
      yield* Effect.promise(() => instance.waitUntilExit());
    }).pipe(Effect.scoped),
  ),
);
