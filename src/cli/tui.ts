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
import { makeRexLayout } from "../attach/Layout.ts";
import { hostRexSearch, rexCommand } from "../attach/rexInstall.ts";
import { ApprovalAnswer, ApprovalGet } from "../approvals/operations.ts";
import { ThreadAttach } from "../attach/operations.ts";
import { HumanInbox, HumanInboxRead } from "../attention/operations.ts";
import * as DaemonClient from "../client/DaemonClient.ts";
import { defaultConfigDir } from "../config/Config.ts";
import * as HostProcess from "../HostProcess.ts";
import { entryFile } from "../regentFiles.ts";
import { MessageSend, WakeBudgetReset } from "../headless/operations.ts";
import { QuestionAnswer, RequestGet } from "../requests/operations.ts";
import { Fleet, ThreadList, ThreadSettle, ThreadUnsettle } from "../threads/operations.ts";
import { attachFromTui } from "../tui/attach.ts";
import { connectionFeed, daemonLink } from "../tui/feed.ts";
import { inboxFromTui } from "../tui/inboxSource.ts";
import { applyFleetEvent, emptyFleet, fleetIn } from "../tui/fleetModel.ts";
import { peekFromTui } from "../tui/peek.ts";
import { settleFromTui } from "../tui/settle.ts";
import { jsonFlag, printJson } from "./output.ts";
import { CliHost, daemonClient } from "./CliHost.ts";
import { AgentShellRefused, cliConnectOptions, humanOnly, type ShellEnv } from "./shellIdentity.ts";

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
  Promise.all([import("react"), import("../tui/App.ts"), import("../tui/screen.ts")]).then(
    ([{ createElement }, { App }, { runFullScreen }]) => ({ createElement, App, runFullScreen }),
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
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a live tree of the project's Threads, children under their parent, with the Requests they serve and the open attention count. A narrow pane gets one line per Thread. Enter or a click opens a Thread through its layout, a click on a project collapses it, v opens peek floating over this Rex tab, or through peek_layout, and p switches between this project and every project. Settled Threads fold into one line under their parent, or a settled group at the bottom of their project. s settles the selected Thread and moves to the next one in play; u unsettles it. n selects the next Thread that needs you, and N the previous. i or Tab switches to the Inbox: every open attention item, approvals, questions, and Messages sent you first, then problems. There y allows an approval, Y allows it for the session, and d denies it with an optional reason; r answers a question, replies to a Message, or messages the item's Thread, from a line you type in; x marks a Message read; b resets a spent Wake budget; o opens the item's Thread, v peeks at it, and a shows the Messages you have read. If the daemon goes away, the tree stays, dimmed, while it tries again; r tries at once. Besides opening, settling, and unsettling a Thread, it changes only what you answer in the Inbox; it never stops or archives a Thread, or sends a Message you didn't type.",
  ),
  Command.withHandler(({ project, all, json }) =>
    Effect.gen(function* () {
      // Enter attaches, s settles, and the Inbox answers, as the user, so only the user's shell may run it.
      const { env, cwd, paths } = yield* CliHost;
      const refused = json ? undefined : humanOnly(env, "open Threads from regent tui");
      if (refused !== undefined) return yield* new AgentShellRefused({ reason: refused });
      // The link closes this first connection when a reconnect replaces it.
      const firstScope = yield* Scope.fork(yield* Effect.scope);
      const daemon = yield* daemonClient.pipe(Scope.provide(firstScope));
      const home = yield* homeProject(daemon, cwd, project);
      if (json) {
        const first = yield* daemon.subscribe(Fleet, { settled: true }).pipe(Stream.runHead);
        if (first._tag === "None") return yield* printJson(null);
        const shown = all ? null : home;
        const { threads, attention } = fleetIn(applyFleetEvent(emptyFleet, first.value), shown);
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
      const attach = attachFromTui({
        dispatch: (threadId, payload) =>
          link.current().dispatch(ThreadAttach, payload, { threadId }),
        origin: block,
      });
      const { settle, unsettle } = settleFromTui({
        settle: (threadId, payload) => link.current().dispatch(ThreadSettle, payload, { threadId }),
        unsettle: (threadId) => link.current().dispatch(ThreadUnsettle, {}, { threadId }),
      });
      const inbox = inboxFromTui({
        messages: (all) => link.current().query(HumanInbox, { all }),
        approval: (approvalId) => link.current().query(ApprovalGet, { approvalId }),
        request: (requestId) => link.current().query(RequestGet, { requestId }),
        markRead: (messageIds) => link.current().dispatch(HumanInboxRead, { messageIds }),
        answerApproval: (threadId, payload) =>
          link.current().dispatch(ApprovalAnswer, payload, { threadId }),
        answerQuestion: (threadId, payload) =>
          link.current().dispatch(QuestionAnswer, payload, { threadId }),
        send: (threadId, body) => link.current().dispatch(MessageSend, { body }, { threadId }),
        resetBudget: (threadId) => link.current().dispatch(WakeBudgetReset, {}, { threadId }),
      });
      const { createElement, App, runFullScreen } = yield* Effect.promise(loadApp);
      yield* runFullScreen(
        createElement(App, {
          feed: yield* connectionFeed(link),
          attach,
          peek,
          settle,
          unsettle,
          inbox,
          ...(env["HOME"] === undefined ? {} : { homeDir: env["HOME"] }),
          home,
          all,
          now: wallClock,
        }),
      );
    }).pipe(Effect.scoped),
  ),
);
