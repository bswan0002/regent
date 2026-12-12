/**
 * `regent tui` (#54, #161): the live fleet tree and the Inbox (`src/tui/App.ts`), connected to the daemon only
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
import { defaultConfigDir } from "../config/Config.ts";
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
    import("../tui/App.ts"),
    import("../tui/screen.ts"),
    import("../tui/daemonCalls.ts"),
    import("../tui/chatLifecycle.ts"),
    import("../tui/chatSource.ts"),
  ]).then(
    ([
      { createElement },
      { App },
      { runFullScreen },
      { tuiDaemonCalls },
      { makeChatLifecycle },
      { makeChatSource },
    ]) => ({
      makeChatSource,
      makeChatLifecycle,
      createElement,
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
    "Show a live tree of the project's Threads, children under their parent, with the Requests they serve and the open attention count. A narrow pane gets one line per Thread. Enter or a click opens a Thread through its layout, and once its TUI opens, the Messages it sent you are read; a click on a project collapses it, v opens peek floating over this Rex tab, or through peek_layout, and p switches between this project and every project. A Thread that owns an isolated workspace shows its branch's pull request after its name, on GitHub or a GitHub Enterprise host, as its state's glyph and #N, which a terminal such as Rex opens on Cmd-click; the detail pane lists its repo, state, and URL. A badge updates when a Thread in the workspace ends a turn, often while the pull request is open and active, less often once it is quiet or closed, never once it is merged, and at once on R, which refreshes every workspace in view, this project's or every project's. Settled Threads fold into one line under their parent, or a settled group at the bottom of their project. s settles the selected Thread and moves to the next one in play; u unsettles it. The detail pane lists the selected Thread's pending waits, and c cancels the oldest, as regent cancel does. n selects the next Thread that needs you, and N the previous. A right click on a Thread, or m, opens its menu: Open, Open in a named layout, Peek, Settle or Unsettle, Refresh pull requests on the owner of an isolated workspace, and Archive. X archives the selected Thread; Archive asks on the status line first, and y archives. i or Tab switches to the Inbox: every open attention item, approvals, questions, and Messages sent you first, then problems. There y allows an approval, Y allows it for the session, and d denies it with an optional reason; r answers a question, replies to a Message, or messages the item's Thread, from a line you type in; x marks a Message read; b resets a spent Wake budget; o opens the item's Thread, v peeks at it, and a shows the Messages you have read. If the daemon goes away, the tree stays, dimmed, while it tries again; r tries at once. Besides opening, settling, unsettling, and archiving a Thread, cancelling a wait, and refreshing pull requests, it changes only what you answer in the Inbox and the Messages an open reads; it stops a Thread only by archiving it, once you answer y, and never sends a Message you didn't type.",
  ),
  Command.withHandler(({ project, all, ascii, json }) =>
    Effect.gen(function* () {
      // Enter attaches and s settles as whoever runs it: the user, or an agent (ADR-0020). A hook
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
        App,
        runFullScreen,
        tuiDaemonCalls,
        makeChatLifecycle,
        makeChatSource,
      } = yield* Effect.promise(loadApp);
      const lifecycle = makeChatLifecycle(block, env);
      const chat = makeChatSource({
        current: link.current,
        connect: DaemonClient.connect(paths.socket, cliConnectOptions(env)),
        configDir: defaultConfigDir(env),
        lifecycle,
        speaker:
          identity.kind === "agent"
            ? identity.speaker
            : identity.kind === "unidentified"
              ? { kind: "human", unidentifiedAgent: true }
              : { kind: "human" },
      });
      const { attach, archive, settle, unsettle, cancelWait, refreshPullRequests, inbox } =
        tuiDaemonCalls({
          current: link.current,
          origin: block,
          ...(identity.kind === "agent" ? { speaker: identity.speaker } : {}),
        });
      yield* runFullScreen(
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
      ).pipe(Effect.ensuring(Effect.promise(() => lifecycle.drain())));
    }).pipe(Effect.scoped),
  ),
);
