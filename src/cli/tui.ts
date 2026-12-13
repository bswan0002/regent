/**
 * `regent tui` (#54, #161): the live fleet tree, Inbox and Chat (`src/tui/App.ts`), connected to the daemon only
 * through its socket, scoped to the project of its cwd as the other commands are. With `--json` it
 * prints the scope's part of the `fleet` stream's first snapshot instead, as every command
 * supports `--json`.
 */
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { layoutNamesIn, makeRexLayout } from "../attach/Layout.ts";
import { hostRexSearch, rexCommand } from "../attach/rexInstall.ts";
import * as DaemonClient from "../client/DaemonClient.ts";
import type { Speaker } from "../client/Verbs.ts";
import { defaultConfigDir, loadSettings } from "../config/Config.ts";
import * as HostProcess from "../HostProcess.ts";
import { entryFile } from "../regentFiles.ts";
import { Fleet, ThreadList } from "../threads/operations.ts";
import { connectionFeed, daemonLink } from "../tui/feed.ts";
import { projectWhere, scopeFleet } from "../fleet/scope.ts";
import { applyFleetEvent, emptyFleet } from "../tui/fleetModel.ts";
import { peekFromTui } from "../tui/peek.ts";
import { jsonFlag, printJson } from "./output.ts";
import { CliHost, daemonClient } from "./CliHost.ts";
import { ShellRefused, cliConnectOptions, type ShellEnv, shellIdentity } from "./shellIdentity.ts";

/**
 * This regent, as peek's command runs it. Rex starts a block's command in its own environment,
 * not this one's, so the state and config directories are passed on: Peek must reach this TUI's
 * daemon, not start one of its own.
 */
const regentCommand = (env: ShellEnv, stateDir: string) => [
  "/usr/bin/env",
  `REGENT_STATE_DIR=${stateDir}`,
  `REGENT_CONFIG_DIR=${defaultConfigDir(env)}`,
  process.execPath,
  entryFile("cli"),
];

/** The Rex block this shell runs in: the origin of its attaches and of peek. */
const rexBlock = (env: ShellEnv) => env["REX_BLOCK"] || undefined;

/**
 * The TUI's own project: `--project`, checked by the daemon, or the one whose directory holds the
 * cwd, resolved as `regent list` resolves it. Null outside any project.
 */
const homeProject = (
  daemon: DaemonClient.DaemonClient,
  cwd: string,
  project: Option.Option<string>,
) =>
  daemon
    .query(ThreadList, {
      cwd,
      ...Option.match(project, { onNone: () => ({}), onSome: (name) => ({ project: name }) }),
    })
    .pipe(Effect.map((list) => list.project));

/**
 * React, Ink, and the app, loaded only when the TUI opens, as harness drivers are loaded only when
 * a Thread runs (`loadDriver`). Ink's dependencies are over half the modules a `regent` command
 * would otherwise load at startup, `--version` included (#266).
 */
const loadApp = () =>
  Promise.all([
    import("react"),
    import("chalk"),
    import("../tui/App.ts"),
    import("../tui/screen.ts"),
    import("../tui/daemonCalls.ts"),
    import("../tui/chatLifecycle.ts"),
    import("../tui/chatSource.ts"),
    import("../tui/theme.ts"),
  ]).then(
    ([
      { createElement },
      { default: chalk },
      { App },
      { runFullScreen },
      { tuiDaemonCalls },
      { makeChatLifecycle },
      { makeChatSource },
      { ThemeContext, themeFor },
    ]) => ({
      makeChatSource,
      makeChatLifecycle,
      createElement,
      ThemeContext,
      themeFor,
      colourLevel: chalk.level,
      App,
      runFullScreen,
      tuiDaemonCalls,
    }),
  );

/** The app's clock, for ages: React renders outside any Effect runtime. */
// @effect-diagnostics-next-line globalDate:off -- Called by React to age rows, outside any Effect runtime.
const wallClock = () => Date.now();

export const tuiCommand = Command.make("tui", {
  project: Flag.String("project").pipe(
    Flag.withDescription(
      "Show this project. Defaults to the project whose directory holds this one, or every project outside any.",
    ),
    Flag.optional,
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription(
      "Start with every project shown. p switches back to this one. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  ascii: Flag.Boolean("ascii").pipe(
    Flag.withDescription(
      "Draw a pull request's state as a letter (O open, D draft, M merged, C closed) instead of a Nerd Font glyph, for a terminal without one. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show the live tree of Threads, their Requests and open attention items. Select a Thread in the tree or Inbox and press Enter or click to chat here. PgUp loads earlier history, Ctrl J adds a line, Enter sends, Ctrl O shows the keys and Esc returns. Chat marks the Messages you see read. It leaves the harness running where it is. Configure open and click in [tui]. C always opens Chat, o attaches or focuses the native TUI and v peeks in Rex. Once the native TUI opens, all the Messages that Thread sent you are read. Right-click a Thread or press m for its menu, including named layouts. Click a project to fold it. The wheel, PgUp, PgDn, Home and End scroll the tree without moving the selection. Press p to switch between this project and all projects, n or N for the next or previous Thread that needs you, s to settle, u to unsettle, or c to cancel the oldest wait. X archives after confirmation. A Thread that owns an isolated workspace shows its branch's pull request. Cmd-click the number in a terminal such as Rex to open it. R refreshes every pull request in view. Press i or Tab for the Inbox, with approvals, questions and Messages first, then problems. There y allows, Y allows for the session, d denies with an optional reason, r answers or replies, x marks a Message read, a shows read Messages and b resets a spent Wake budget. If the daemon goes away, the tree stays dimmed while the TUI reconnects. Press r to retry or ? for help.",
  ),
  Command.withHandler(({ project, all, ascii, json }) =>
    Effect.gen(function* () {
      // Actions speak as whoever runs the TUI: the user, or an agent (ADR-0020). A hook
      // has no terminal to run it in.
      const { env, cwd, paths } = yield* CliHost;
      const identity = shellIdentity(env);
      if (!json && identity.kind === "refused") {
        return yield* new ShellRefused({ reason: identity.reason });
      }
      if (!json && identity.kind === "hook") {
        return yield* new ShellRefused({
          reason: "This shell belongs to a Regent hook, which cannot open regent tui.",
        });
      }
      // The link closes this first connection when a reconnect replaces it.
      const firstScope = yield* Scope.fork(yield* Effect.scope);
      const daemon = yield* daemonClient.pipe(Scope.provide(firstScope));
      const home = yield* homeProject(daemon, cwd, project);
      if (json) {
        const first = yield* daemon.subscribe(Fleet, {}).pipe(Stream.runHead);
        if (first._tag === "None") return yield* printJson(null);
        const shown = all ? null : home;
        const { threads, attention } = scopeFleet(applyFleetEvent(emptyFleet, first.value), {
          where: projectWhere(shown),
          settled: true,
        });
        return yield* printJson({ project: shown, threads, attention });
      }
      // A Daemon restart drops the connection, so the TUI's commands go on whichever is open now.
      const link = yield* daemonLink(
        { client: daemon, scope: firstScope },
        DaemonClient.connect(paths.socket, cliConnectOptions(env)),
      );
      const block = rexBlock(env);
      const peek = peekFromTui({
        // Rex's own, when this pane's PATH lacks it, as the daemon's layouts find it (#534).
        rex: makeRexLayout({ rex: rexCommand(hostRexSearch(env, yield* HostProcess.Platform)) }),
        origin: block,
        regent: regentCommand(env, paths.stateDir),
        configDir: defaultConfigDir(env),
      });
      const {
        createElement,
        ThemeContext,
        themeFor,
        colourLevel,
        App,
        runFullScreen,
        tuiDaemonCalls,
        makeChatLifecycle,
        makeChatSource,
      } = yield* Effect.promise(loadApp);
      const lifecycle = makeChatLifecycle(block, env);
      const speaker: Speaker =
        identity.kind === "agent"
          ? identity.speaker
          : identity.kind === "unidentified"
            ? { kind: "human", unidentifiedAgent: true }
            : { kind: "human" };
      const chat = makeChatSource({
        current: link.current,
        connect: DaemonClient.connect(paths.socket, cliConnectOptions(env)),
        configDir: defaultConfigDir(env),
        lifecycle,
        speaker,
      });
      const { attach, archive, settle, unsettle, cancelWait, refreshPullRequests, inbox } =
        tuiDaemonCalls({
          current: link.current,
          origin: block,
          speaker,
        });
      // A config.toml that can't be read has already failed the command, at `homeProject`.
      const settings = loadSettings(defaultConfigDir(env));
      const theme = themeFor("problem" in settings ? undefined : settings.tui.colors, {
        level: colourLevel,
        noColor: !!env["NO_COLOR"],
      });
      yield* runFullScreen(
        createElement(
          ThemeContext,
          { value: theme },
          createElement(App, {
            chat,
            feed: yield* connectionFeed(link),
            attach,
            archive,
            layouts: () => layoutNamesIn(defaultConfigDir(env)),
            peek,
            settle,
            unsettle,
            cancelWait,
            refreshPullRequests,
            inbox,
            ...(env["HOME"] === undefined ? {} : { homeDir: env["HOME"] }),
            home,
            all,
            now: wallClock,
            glyphs: ascii ? "ascii" : "nerd",
          }),
        ),
      ).pipe(Effect.ensuring(Effect.promise(() => lifecycle.drain())));
    }).pipe(Effect.scoped),
  ),
);
