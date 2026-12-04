/**
 * Thread commands: `new`, `list`, `show`, `rename`, `archive`, `stop`, `attach`, `detach`, `set`, `send`,
 * `peek`, `budget`, `roles`, `delegate`, `requests`, and `answer`.
 *
 * A command that speaks for this shell runs through the verbs module (`../client/Verbs.ts`) and
 * words its outcome; the rest map to one engine command or query. `--json` prints the Daemon's
 * result, as t3code's thread CLI does (`apps/server/src/cli/thread.ts:905-908,1020-1068`, commit
 * 73c1866).
 *
 * Deviation: t3code's thread CLI calls one tool per command. A command here first resolves the
 * Thread with a query, because an engine command is addressed by Thread id.
 */
import type { DeliveryVerdict } from "../harness/HarnessDefinition.ts";
import { Argument, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { CallFailed } from "../client/Connection.ts";
import type { DaemonClient } from "../client/DaemonClient.ts";
import * as Verbs from "../client/Verbs.ts";
import type {
  AmbiguousThread,
  NoSuchQuestion,
  ParentUnresolved,
  ThreadNotFound,
  WrongSpeaker,
} from "../client/Verbs.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import {
  type AccountPause,
  DeliveryMode,
  parseAfter,
  type PeekEvent,
  type SendResult,
  ThreadPeek,
  WakeBudgetReset,
} from "../headless/operations.ts";
import {
  type DelegatedChild,
  parseDelegateArgs,
  type ArchiveResult,
  RoleList,
  ThreadList,
  ThreadResolve,
  ThreadSet,
  ThreadShow,
  type ThreadView,
  type TurnView,
  WakePolicy,
} from "../threads/operations.ts";
import type { FailureClass, FailureView } from "../headless/turnFailure.ts";
import {
  AttachDryRun,
  type AttachResult,
  type ChosenLayout,
  type DetachRequestResult,
  whereTuiOpens,
} from "../attach/operations.ts";
import { claimAsked, runTui } from "../attach/wrapper.ts";
import { BUILT_IN_HARNESS_NAMES } from "../harness/builtIn.ts";
import { modelLabel, NO_PROJECT, PermissionMode, scopePhrase } from "../threads/vocabulary.ts";
import { Isolation } from "../roles/Roles.ts";
import {
  type FinishedDelegate,
  settledWorkspace,
  WorkspaceKept,
} from "../workspaces/awaitWorkspace.ts";
import { WorkspaceFind, WorkspaceRemove } from "../workspaces/operations.ts";
import { type BatchView, type RequestView } from "../requests/operations.ts";
import { CliHost, type CliHostShape, daemonClient, requireHuman } from "./CliHost.ts";
import { ExitCode, jsonFlag, localClock, localDate, localTime, printJson } from "./output.ts";
import {
  AgentShellRefused,
  humanOnly,
  partyNamer,
  type ShellEnv,
  shellIdentity,
} from "./shellIdentity.ts";

/**
 * A Thread or Project as typed, with the shell's `~` put back: unquoted, `~/name` and `~` reach
 * regent as `$HOME/name` and `$HOME`, which name no Thread or Project (ADR-0016).
 */
const unexpandHome = (env: ShellEnv, value: string): string => {
  const home = env["HOME"];
  if (home === undefined || home === "") return value;
  if (value === home) return NO_PROJECT;
  const rest = value.startsWith(`${home}/`) ? value.slice(home.length + 1) : "";
  return rest !== "" && !rest.includes("/") ? `${NO_PROJECT}/${rest}` : value;
};

/** Read through `scopeOf` or `threadRef`, which put back the shell's `~`. */
export const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("Project name. Defaults to the Project whose directory holds this one."),
  Flag.optional,
);

/** Read through `threadRef`, which puts back the shell's `~`. */
export const threadArgument = Argument.String("thread").pipe(
  Argument.withDescription("Thread name, project/name, ~/name for one outside any Project, or id."),
);

const rexBlockFlag = Flag.String("rex-block").pipe(
  Flag.withDescription(
    "The Rex block the Attach is asked from (its Origin), which the Layout may place the TUI beside. Defaults to this terminal's block (REX_BLOCK). A Rex action passes the block that had focus.",
  ),
  Flag.optional,
);

const hereFlag = Flag.Boolean("here").pipe(
  Flag.withDescription(
    "Run the Thread's TUI in this terminal instead of opening it through its Layout. Closing the TUI Detaches the Thread. Refused in an agent's shell. Off by default.",
  ),
  Flag.withDefault(false),
);

const dryRunFlag = Flag.Boolean("dry-run").pipe(
  Flag.withDescription(
    "Print the Layout request an Attach would send now, Origin included, and the Layout that would get it, without Attaching. Off by default.",
  ),
  Flag.withDefault(false),
);

/** The Rex block this terminal is, when it is one. */
const ownBlock = (env: ShellEnv) => env["REX_BLOCK"] || undefined;

/** The Attach's Origin: `--rex-block`, else this terminal's own Rex block. */
const originOf = (rexBlock: Option.Option<string>) =>
  CliHost.useSync(({ env }) => Option.getOrUndefined(rexBlock) ?? ownBlock(env));

/** `--here` without `--attach` on `regent new`. */
class HereNeedsAttach extends Schema.TaggedError<HereNeedsAttach>()("HereNeedsAttach", {}) {
  override get message(): string {
    return "--here opens the new Thread's TUI in this terminal, so it needs --attach.";
  }
}

/** `--dry-run` with `--here`, which opens no Layout. */
class DryRunWithHere extends Schema.TaggedError<DryRunWithHere>()("DryRunWithHere", {}) {
  override get message(): string {
    return "--here opens no Layout, so --dry-run has no Layout request to show. Leave out --here.";
  }
}

/** A text given as `-` found stdin empty or unreadable, or `-` came with other text. */
class InvalidStdinText extends Schema.TaggedError<InvalidStdinText>()("InvalidStdinText", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** A text or file given as this is read from stdin, in full (#390). */
const FROM_STDIN = "-";

/** All of stdin, as text. */
const readStdin = Effect.gen(function* () {
  return yield* (yield* Stdio.Stdio).stdin.pipe(Stream.decodeText, Stream.mkString);
});

/** `text`, or stdin in full when it is `-`. `what` names the text, as a sentence starts it. */
const textOrStdin = Effect.fn("cli/threads.textOrStdin")(function* (text: string, what: string) {
  if (text !== FROM_STDIN) return text;
  const read = yield* readStdin.pipe(
    Effect.mapError(
      (error) =>
        new InvalidStdinText({ reason: `${what} is -, but stdin is unreadable: ${error.message}` }),
    ),
  );
  if (read.trim() === "") {
    return yield* new InvalidStdinText({
      reason: `${what} is -, which reads it from stdin, but stdin is empty.`,
    });
  }
  return read;
});

/** `regent attach`'s `--dry-run` and `--here`: not both, and `--here` only in the user's shell. */
const checkDryRun = (
  here: boolean,
  dryRun: boolean,
): Effect.Effect<void, DryRunWithHere | AgentShellRefused, CliHost> =>
  here && dryRun ? Effect.fail(new DryRunWithHere()) : refuseHereInAgentShell(here);

/** `--here` runs a TUI in this terminal, which must not be an agent's tool call. */
const refuseHereInAgentShell = (here: boolean) =>
  here ? requireHuman("run a Thread's TUI with --here") : Effect.void;

/** `regent new`'s `--here`: it needs `--attach`, and the user's shell. */
const checkHere = (
  here: boolean,
  attach: boolean,
): Effect.Effect<void, HereNeedsAttach | AgentShellRefused, CliHost> =>
  here && !attach ? Effect.fail(new HereNeedsAttach()) : refuseHereInAgentShell(here);

/**
 * Runs the TUI of an Attach asked for `--here` in this terminal until it exits, or reports that
 * the Thread is Attached elsewhere.
 */
const runHere = Effect.fn("cli/threads.runHere")(function* (
  daemon: DaemonClient,
  threadId: string,
  attach: AttachResult,
  json: boolean,
) {
  if (attach.attachId !== undefined && attach.midTurn) {
    yield* Console.error(
      `${attach.thread}'s Headless turn stops at its next tool boundary, then its TUI opens here and continues the turn.`,
    );
  }
  const { env, paths } = yield* CliHost;
  const claimed = yield* claimAsked(daemon, threadId, attach, ownBlock(env));
  if (claimed._tag === "Elsewhere") {
    return yield* json ? printJson(claimed.attach) : Console.log(describeAttach(claimed.attach));
  }
  const exit = yield* runTui(paths, claimed);
  if (exit.code !== 0) return yield* new ExitCode({ code: exit.code ?? 1 });
});

const scopeIn = ({ env, cwd }: CliHostShape, project: Option.Option<string>) => ({
  cwd,
  ...Option.match(project, {
    onNone: () => ({}),
    onSome: (name) => ({ project: unexpandHome(env, name) }),
  }),
});

/** The cwd, and `--project` when given: where a command was run. */
export const scopeOf = (project: Option.Option<string>) =>
  CliHost.useSync((host) => scopeIn(host, project));

/** A Thread as typed, and where the command was run, which a name is resolved in. */
export const threadRef = (thread: string, project: Option.Option<string>) =>
  CliHost.useSync((host) => ({
    ref: unexpandHome(host.env, thread),
    where: scopeIn(host, project),
  }));

/** `partyNamer` for this shell. */
const partyHere = CliHost.useSync(({ env }) => partyNamer(env));

export const withDaemon = Effect.fn("cli/threads.withDaemon")(function* <A, E, R>(
  use: (daemon: DaemonClient) => Effect.Effect<A, E, R>,
) {
  return yield* use(yield* daemonClient);
}, Effect.scoped);

const qualified = (thread: ThreadView) => `${thread.project}/${thread.name}`;

/** The line that says new Threads have no Project (ADR-0016), or none when they have one. */
const noProjectLine = (thread: ThreadView, subject: "It belongs" | "They belong" = "It belongs") =>
  thread.project === NO_PROJECT
    ? [
        `${subject} to no Project, so only global Roles, limits, and Hooks apply, and ${subject === "It belongs" ? "it runs" : "they run"} in ${thread.cwd} for life.`,
      ]
    : [];

export const table = (rows: ReadonlyArray<ReadonlyArray<string>>) => {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
};

/**
 * The verbs module as this shell's speaker, or why this shell may not send, checked before the
 * Daemon is started. Each verb connects, or starts the Daemon, itself.
 */
const shellVerbs = Effect.gen(function* () {
  const host = yield* CliHost;
  const identity = shellIdentity(host.env);
  if (identity.kind === "refused") {
    return yield* new AgentShellRefused({ reason: identity.reason });
  }
  return Verbs.make(
    identity.kind === "agent"
      ? { kind: "agent", threadId: identity.from.threadId, credentials: () => identity.from }
      : identity,
    (hello) => connectOrStart(host.paths, { client: "cli", ...hello }, host.launcher),
  );
});

/** `shellVerbs`, and the Thread a command names, as `threadRef` reads it. */
const verbsOn = (thread: string, project: Option.Option<string>) =>
  Effect.all([shellVerbs, threadRef(thread, project)]);

/**
 * A reference that named no single Thread, as the Daemon rejected it, so the text and `--json`
 * read as they did before the verbs module.
 */
const unresolved = (error: ThreadNotFound | AmbiguousThread) =>
  new CallFailed({ error: error.error });

/**
 * A verb as a command runs it: on its own connection, closed when it returns, and with a
 * reference that named no single Thread failing as `unresolved`.
 */
const asCommand = <A, E extends { readonly _tag: string }, R>(verb: Effect.Effect<A, E, R>) =>
  verb.pipe(
    Effect.scoped,
    Effect.catchIf(
      (error): error is Extract<E, ThreadNotFound | AmbiguousThread> =>
        error._tag === "ThreadNotFound" || error._tag === "AmbiguousThread",
      (error) => Effect.fail(unresolved(error)),
    ),
  );

/** A Delegate's Parent that did not resolve, as the failure that stopped it. */
const parentUnresolved = (failure: ParentUnresolved) =>
  failure.error._tag === "ThreadNotFound" || failure.error._tag === "AmbiguousThread"
    ? unresolved(failure.error)
    : failure.error;

/**
 * The answer verb's own refusals, worded as before it existed: a Hook's as any user-only
 * command's in its shell, and a reference to something other than a Question as the Daemon
 * rejects answering it.
 */
export const answerRefusal = (env: ShellEnv, error: WrongSpeaker | NoSuchQuestion) =>
  error._tag === "WrongSpeaker"
    ? new AgentShellRefused({ reason: humanOnly(env, "answer a Question") ?? error.message })
    : new CallFailed({
        error: { code: "rejected", message: `No Question ${error.reference}.` },
      });

const describeSend = (thread: ThreadView, sent: SendResult) => {
  const name = qualified(thread);
  const later = `\`regent show ${name}\` or \`regent peek ${name}\` shows what happens to it.`;
  switch (sent.outcome) {
    case "woke":
      return `Message ${sent.messageId} woke ${name}, which runs a turn on it now.`;
    case "queued":
      return `Message ${sent.messageId} queued in ${name}'s Inbox${sent.fallback === undefined ? "" : ` instead (${sent.fallback})`}: it is delivered when the current turn ends, with any other waiting Messages.`;
    case "held":
      return `Message ${sent.messageId} is held in ${name}'s Inbox: its Wake budget is spent. \`regent budget ${name} --reset\` releases it. ${later}`;
    case "steer-requested":
      return `Message ${sent.messageId} is being steered into ${name}'s running turn. It counts as steered only once the Harness reads it; otherwise it goes back to the Inbox. ${later}`;
    case "interrupt-requested":
      return `Message ${sent.messageId} is interrupting ${name}'s running turn; it is delivered once the turn stops. ${later}`;
    case "delayed":
      return `Message ${sent.messageId} waits in ${name}'s Inbox until ${sent.dueAt}, then goes as if sent then. ${later}`;
  }
};

const newCommand = Command.make("new", {
  message: Argument.String("message").pipe(
    Argument.withDescription(
      "A first Message, from you, or - to read it from stdin. The Thread runs its first turn on it.",
    ),
    Argument.optional,
  ),
  project: projectFlag,
  name: Flag.String("name").pipe(
    Flag.withDescription(
      "Thread name. Defaults to the Role name (with --role) or the Harness name, plus a counter.",
    ),
    Flag.optional,
  ),
  role: Flag.String("role").pipe(
    Flag.withDescription(
      "The Role to start from (`regent roles` lists them). Defaults to general. The flags below override its fields.",
    ),
    Flag.optional,
  ),
  harness: Flag.Literals("harness", BUILT_IN_HARNESS_NAMES).pipe(
    Flag.withDescription(
      `Harness. Defaults to the Role's, else, from an agent's shell in its own Project, the agent's, else the Project's, else ${BUILT_IN_HARNESS_NAMES[0]}.`,
    ),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription(
      "Model. Defaults to the Role's, else, from an agent's shell in its own Project, the agent's, else the Project's defaults.model, else the Harness's own.",
    ),
    Flag.optional,
  ),
  permissionMode: Flag.Literals("permission-mode", PermissionMode.literals).pipe(
    Flag.withDescription(
      "Permission mode. Defaults to the Role's, else, from an agent's shell in its own Project, the agent's, else the Project's, else auto. From an agent's shell, never broader than that agent's, nor, in another Project, than the default.",
    ),
    Flag.optional,
  ),
  attach: Flag.Boolean("attach").pipe(
    Flag.withDescription(
      "Open the new Thread's TUI through its Layout. A Claude Thread is born in that TUI, and gets the message there. A Codex Thread starts Headless, and its TUI joins it. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  here: hereFlag,
  rexBlock: rexBlockFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Create a Thread in a Project, or, outside every Project's directories, one with no Project that runs in this directory. With a message, the Thread runs its first turn on it, Headless. With --attach, it opens in its TUI instead, and with --attach --here in this terminal.",
  ),
  Command.withHandler((flags) =>
    // An agent's shell creates as that agent, so its Permission mode caps the new Thread's.
    Effect.flatMap(checkHere(flags.here, flags.attach).pipe(Effect.andThen(shellVerbs)), (verbs) =>
      Effect.gen(function* () {
        const message = Option.isSome(flags.message)
          ? yield* textOrStdin(flags.message.value, "The Message")
          : undefined;
        const origin = yield* originOf(flags.rexBlock);
        // Its connection closes before `--here` runs the TUI on one of its own.
        const { thread, sent, attached } = yield* Effect.scoped(
          verbs.create({
            where: yield* scopeOf(flags.project),
            name: Option.getOrUndefined(flags.name),
            harness: Option.getOrUndefined(flags.harness),
            model: Option.getOrUndefined(flags.model),
            permissionMode: Option.getOrUndefined(flags.permissionMode),
            role: Option.getOrUndefined(flags.role),
            message,
            attach: flags.attach ? { origin, ...(flags.here ? { here: true } : {}) } : undefined,
          }),
        );
        if (flags.json) {
          yield* printJson({
            ...thread,
            ...(sent === undefined ? {} : { sent }),
            ...(attached === undefined ? {} : { attach: attached }),
          });
          if (attached !== undefined && flags.here) {
            yield* withDaemon((daemon) => runHere(daemon, thread.id, attached, true));
          }
          return;
        }
        yield* Console.log(
          `Created Thread ${qualified(thread)} (${thread.id}) from Role ${thread.role}: ${thread.harness}, model ${modelLabel(thread.model, thread.harness)}, Permission mode ${thread.permissionMode}${thread.steppedDownFrom === undefined ? "" : ` (stepped down from the Role's ${thread.steppedDownFrom}, which is broader than yours)`}.`,
        );
        for (const line of noProjectLine(thread)) yield* Console.log(line);
        if (sent !== undefined) yield* Console.log(describeSend(thread, sent));
        if (attached !== undefined && flags.here) {
          return yield* withDaemon((daemon) => runHere(daemon, thread.id, attached, false));
        }
        if (attached !== undefined) yield* Console.log(describeAttach(attached));
      }),
    ),
  ),
);

const listCommand = Command.make("list", {
  project: projectFlag,
  all: Flag.Boolean("all").pipe(
    Flag.withDescription(
      "List every Project's Threads, even inside a Project's directory. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  archived: Flag.Boolean("archived").pipe(
    Flag.withDescription("Include archived Threads. Off by default."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List Threads with their Project, Harness, Mode, turn state, Inbox count, and Wake budget left. Inside a Project's directory, lists that Project's.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const list = yield* daemon.query(ThreadList, {
          ...(yield* scopeOf(flags.project)),
          all: flags.all,
          archived: flags.archived,
        });
        if (flags.json) return yield* printJson(list);
        for (const problem of list.problems) {
          yield* Console.error(`regent: Project disabled: ${problem}`);
        }
        if (list.threads.length === 0) {
          return yield* Console.log(
            list.project === null ? "No Threads." : `No Threads ${scopePhrase(list.project)}.`,
          );
        }
        yield* Console.log(
          table([
            ["NAME", "PROJECT", "HARNESS", "MODE", "TURN", "INBOX", "WAKE BUDGET"],
            ...list.threads.map((thread) => [
              thread.name,
              thread.project,
              thread.harness,
              thread.archivedAt === null ? thread.mode : "archived",
              thread.turnState,
              String(thread.inboxCount),
              String(thread.wakeBudgetLeft),
            ]),
          ]),
        );
      }),
    ),
  ),
);

const showCommand = Command.make("show", {
  thread: threadArgument,
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a Thread's record, Harness session, Lease holder, recent turns, recent Messages, and recent Hook runs.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const party = yield* partyHere;
        const { ref, where } = yield* threadRef(flags.thread, flags.project);
        const thread = yield* daemon.query(ThreadShow, { ...where, ref });
        if (flags.json) return yield* printJson(thread);
        const none = "(none)";
        yield* Console.log(
          [
            `Thread ${qualified(thread)}${thread.archivedAt === null ? "" : " (archived)"}`,
            `  id               ${thread.id}`,
            `  Project          ${thread.project === NO_PROJECT ? "none" : thread.project}`,
            `  Harness          ${thread.harness}`,
            `  model            ${modelLabel(thread.model, thread.harness)}`,
            `  Permission mode  ${thread.permissionMode}`,
            ...(thread.role === null ? [] : [`  Role             ${thread.role}`]),
            ...(thread.layout === null ? [] : [`  Layout           ${thread.layout.join(" ")}`]),
            `  cwd              ${thread.cwd}`,
            `  Mode             ${thread.mode}`,
            `  turn state       ${thread.turnState}`,
            ...thread.approvals.map(
              (approval) =>
                `    Approval ${approval.id} waits: ${approval.tool}${approval.title === null ? "" : ` (${approval.title})`}. \`regent approve ${approval.id}\` or \`regent deny ${approval.id}\`.`,
            ),
            `  Inbox            ${thread.inboxCount}${thread.heldCount === 0 ? "" : ` (${thread.heldCount} held by the Wake budget)`}`,
            ...(thread.paused === undefined ? [] : [`    ${accountWait(thread.paused)}`]),
            ...thread.delayed.map(
              (message) =>
                `    due ${message.dueAt}  from ${party(message.sender)}: ${firstLine(message.body)}`,
            ),
            `  Wake budget left ${thread.wakeBudgetLeft} of ${thread.wakeBudget}`,
            `  created          ${localTime(thread.createdAt)}`,
            ...(thread.archivedAt === null ? [] : [`  archived         ${thread.archivedAt}`]),
            `  Harness session  ${thread.session.current ?? none}${
              thread.session.held === true
                ? " (cannot be resumed, but may be live: held until you message the Thread)"
                : ""
            }`,
            ...thread.session.superseded.map((session) => `    superseded     ${session}`),
            `  Lease holder     ${
              thread.lease === null
                ? none
                : `${thread.lease.holder} process, pid ${thread.lease.pid}, since ${thread.lease.since}`
            }`,
            ...(thread.attach === null
              ? []
              : [
                  `  Attach           ${thread.attach.status}${thread.attach.block === null ? "" : `, Rex ${thread.attach.block}`}, ${thread.attach.shared ? "sharing the Headless process" : `Adapter ${thread.attach.adapter ? "connected" : "not connected"}`}`,
                  `    asked by       ${party(thread.attach.requestedBy)}${thread.attach.origin === null ? "" : `, from Rex ${thread.attach.origin}`}`,
                  ...(thread.attach.closingBy === undefined
                    ? []
                    : [`    closing        asked by ${party(thread.attach.closingBy)}`]),
                ]),
            `  recent turns     ${thread.recentTurns.length === 0 ? none : ""}`,
            ...thread.recentTurns.map((turn) => `    ${formatTurn(turn, party)}`),
            `  recent Messages  ${thread.recentMessages.length === 0 ? none : ""}`,
            ...thread.recentMessages.map(
              (message) =>
                `    ${localTime(message.createdAt)}  from ${party(message.sender)}, ${message.outcome}, now ${message.status}${message.failure === null ? "" : ` (${message.failure})`}: ${firstLine(message.body)}`,
            ),
            `  recent Hook runs ${thread.recentHookRuns.length === 0 ? none : ""}`,
            ...thread.recentHookRuns.map(
              (run) =>
                `    ${run.finishedAt}  ${run.event} hook:${run.hook} ${run.outcome}${run.detail === null ? "" : `: ${firstLine(run.detail)}`}`,
            ),
          ]
            .map((line) => line.trimEnd())
            .join("\n"),
        );
      }),
    ),
  ),
);

const resolveThread = (daemon: DaemonClient, thread: string, project: Option.Option<string>) =>
  Effect.flatMap(threadRef(thread, project), ({ ref, where }) =>
    daemon.query(ThreadResolve, { ...where, ref }),
  );

const renameCommand = Command.make("rename", {
  thread: threadArgument,
  name: Argument.String("new-name").pipe(Argument.withDescription("The new Thread name.")),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Rename a Thread. The old name stops resolving at once; no redirect is kept. Run from an agent's shell, it renames only that agent's own descendants.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(verbsOn(flags.thread, flags.project), ([verbs, thread]) =>
      verbs.rename({ thread, name: flags.name }).pipe(
        asCommand,
        Effect.flatMap(({ renamed }) =>
          flags.json
            ? printJson(renamed)
            : Console.log(
                `Renamed ${renamed.project}/${renamed.previousName} to ${qualified(renamed)} (${renamed.id}).`,
              ),
        ),
      ),
    ),
  ),
);

/**
 * `archive --if-idle`'s exit code when outstanding work kept the Thread live (#174): not 1, so a
 * script can tell it from a failure.
 */
const ARCHIVE_BUSY_EXIT_CODE = 2;

/** `regent archive`'s text. `target` is the Thread asked for, which `already-archived` names. */
const formatArchive = (
  result: ArchiveResult,
  target: ThreadView,
  party: (sender: string) => string,
): ReadonlyArray<string> => {
  if (result.outcome === "already-archived") {
    return [`${qualified(target)} (${target.id}) is already archived. Nothing changed.`];
  }
  if (result.outcome === "busy") {
    return [
      `Left ${qualified(target)} (${target.id}) live: it has work outstanding.`,
      ...result.busy.map((item) => `  ${item.reason}`),
    ];
  }
  const failed = result.failedMessages;
  return [
    ...result.archived.map(
      (thread) =>
        `Archived ${qualified(thread)} (${thread.id}). Read it with \`regent show ${thread.id}\`.`,
    ),
    ...(failed.length === 0
      ? []
      : [
          `${failed.length} undelivered Message${failed.length === 1 ? "" : "s"} failed and will not be delivered:`,
          ...failed.map(
            (message) => `  from ${party(message.sender)}: ${message.body.split("\n")[0]}`,
          ),
        ]),
  ];
};

const archiveCommand = Command.make("archive", {
  thread: threadArgument,
  ifIdle: Flag.Boolean("if-idle").pipe(
    Flag.withDescription(
      `Archive only if the Thread and every Thread below it are idle and not Attached, with nothing in their Inboxes and no open Requests either way. Otherwise change nothing, say why, and exit with code ${ARCHIVE_BUSY_EXIT_CODE}. A Thread already archived succeeds unchanged, so a script that may run twice names the Thread by id: a name stops resolving once its Thread is archived. Off by default.`,
    ),
    Flag.withDefault(false),
  ),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Archive a Thread and every Thread below it. It is never deleted: `regent show <id>` still reads it, and its name is free. Run from an agent's shell, it archives only that agent's own descendants.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(verbsOn(flags.thread, flags.project), ([verbs, thread]) =>
      verbs.archive({ thread, ifIdle: flags.ifIdle }).pipe(
        asCommand,
        Effect.flatMap(({ thread: target, archived: result }) =>
          Effect.gen(function* () {
            if (flags.json) yield* printJson(result);
            else {
              for (const line of formatArchive(result, target, yield* partyHere)) {
                yield* Console.log(line);
              }
            }
            if (result.outcome === "busy") {
              return yield* new ExitCode({ code: ARCHIVE_BUSY_EXIT_CODE });
            }
          }),
        ),
      ),
    ),
  ),
);

const stopCommand = Command.make("stop", {
  thread: threadArgument,
  reason: Flag.String("reason").pipe(
    Flag.withDescription("Why. The stopped Threads and their requesters are told."),
    Flag.optional,
  ),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Stop a Thread and every Thread below it, each Child first: interrupt its turn, cancel the Request it serves and those waiting for it. Stopped Threads stay live and idle; their Inboxes wait until you next message them.",
  ),
  Command.withHandler((flags) =>
    // From an agent's shell, as that agent: it may stop only Threads below it.
    Effect.flatMap(verbsOn(flags.thread, flags.project), ([verbs, thread]) =>
      verbs.stop({ thread, reason: Option.getOrUndefined(flags.reason) }).pipe(
        asCommand,
        Effect.flatMap(({ stopped: result }) =>
          Effect.gen(function* () {
            if (flags.json) return yield* printJson(result);
            for (const thread of result.stopped) {
              yield* Console.log(`Stopped ${thread.thread} (${thread.id}).`);
            }
            yield* Console.log(
              result.cancelled.length === 0
                ? "No Requests were cancelled."
                : `Cancelled ${result.cancelled.length === 1 ? "Request" : "Requests"} ${result.cancelled.join(", ")}.`,
            );
          }),
        ),
      ),
    ),
  ),
);

const setCommand = Command.make("set", {
  thread: threadArgument,
  model: Flag.String("model").pipe(Flag.withDescription("The new model."), Flag.optional),
  permissionMode: Flag.Literals("permission-mode", PermissionMode.literals).pipe(
    Flag.withDescription("The new Permission mode. pi records it but does not enforce it."),
    Flag.optional,
  ),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Change a Thread's model or Permission mode. A running Headless Claude process takes them at once; every later launch uses them. Only you can run it, not an agent.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      requireHuman("change a Thread's settings"),
      withDaemon((daemon) =>
        Effect.gen(function* () {
          const target = yield* resolveThread(daemon, flags.thread, flags.project);
          const result = yield* daemon.dispatch(
            ThreadSet,
            {
              ...Option.match(flags.model, {
                onNone: () => ({}),
                onSome: (model) => ({ model }),
              }),
              ...Option.match(flags.permissionMode, {
                onNone: () => ({}),
                onSome: (permissionMode) => ({ permissionMode }),
              }),
            },
            { threadId: target.id },
          );
          if (flags.json) return yield* printJson(result);
          const name = qualified(result.thread);
          yield* Console.log(
            result.changed.length === 0
              ? `${name} already has those settings.`
              : result.changed
                  .map(
                    (change) =>
                      `${name}: ${change.setting === "model" ? "model" : "Permission mode"} ${change.from ?? modelLabel(null, result.thread.harness)} -> ${change.to}.`,
                  )
                  .join("\n"),
          );
          if (result.note !== undefined) yield* Console.log(result.note);
        }),
      ),
    ),
  ),
);

const describeAttach = (result: AttachResult): string => {
  switch (result.outcome) {
    case "focused":
      return `${result.thread} is already Attached, in Rex ${result.block}; focused its TUI.`;
    case "attached":
      return result.block === undefined
        ? `${result.thread} is already Attached, in a Rex block regent does not know, so it cannot focus it.`
        : `${result.thread} is already Attached, in Rex ${result.block}; left the focus where it is.`;
    case "pending":
      return `${result.thread} is already being Attached; its TUI opens ${whereTuiOpens(result)} shortly.`;
    case "attaching":
      return result.midTurn
        ? `Attaching ${result.thread}: its Headless turn stops at the next tool boundary, then its TUI opens ${whereTuiOpens(result)} and continues the turn.`
        : `Attaching ${result.thread}: its TUI opens ${whereTuiOpens(result)}.`;
  }
};

const describeLayout = (layout: ChosenLayout): string => {
  switch (layout.kind) {
    case "default":
      return "Layout: regent's built-in default, a new Rex tab beside the Origin's.";
    case "thread":
      return `Layout: ${layout.argv.join(" ")}, the Thread's own${layout.role === null ? "" : `, from Role ${layout.role}`}.`;
    case "project":
      return `Layout: ${layout.argv.join(" ")}, from ${layout.file}.`;
  }
};

const describeDryRun = (dryRun: typeof AttachDryRun.result.Type): string => {
  const { instead, thread } = dryRun;
  const where = instead?.block === undefined ? "" : `, in Rex ${instead.block}`;
  const note =
    instead === undefined
      ? []
      : [
          instead.outcome === "pending"
            ? `${thread} is already being Attached, so an Attach now would run no Layout. Once it is Headless, its Layout would get the request below.`
            : `${thread} is already Attached${where}, so an Attach now would ${instead.outcome === "focused" ? "focus its TUI" : "leave it as it is"} and run no Layout. Once it is Headless, its Layout would get the request below.`,
        ];
  return [
    ...note,
    describeLayout(dryRun.layout),
    "Layout request, on the Layout's stdin:",
    JSON.stringify(dryRun.request, null, 2),
  ].join("\n");
};

const attachCommand = Command.make("attach", {
  thread: threadArgument,
  here: hereFlag,
  dryRun: dryRunFlag,
  rexBlock: rexBlockFlag,
  focus: Flag.Boolean("focus").pipe(
    Flag.withDescription(
      "Whether the Layout takes focus, and whether an already Attached Thread's TUI is focused. --no-focus leaves the focus where it is. Defaults to --focus in your shell and --no-focus in an agent's or a Hook's.",
    ),
    Flag.optional,
  ),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Open the Thread's native TUI through its Layout, or with --here in this terminal. Closing the TUI Detaches it back to Headless. A Codex TUI joins the Thread's running Headless process instead of stopping it. Run from an agent's shell, it Attaches only that agent's own descendants, only while the agent is Attached itself, with the agent's own block as the Origin.",
  ),
  Command.withHandler((flags) =>
    checkDryRun(flags.here, flags.dryRun).pipe(
      Effect.andThen(shellVerbs),
      Effect.flatMap((verbs) =>
        Effect.gen(function* () {
          const thread = yield* threadRef(flags.thread, flags.project);
          const origin = yield* originOf(flags.rexBlock);
          const focus = Option.getOrUndefined(flags.focus);
          if (flags.dryRun) {
            const { dryRun } = yield* asCommand(verbs.attachDryRun({ thread, origin, focus }));
            return yield* flags.json ? printJson(dryRun) : Console.log(describeDryRun(dryRun));
          }
          if (flags.here) {
            const { thread: target, attached } = yield* asCommand(
              verbs.attach({ thread, origin, here: true }),
            );
            return yield* withDaemon((daemon) => runHere(daemon, target.id, attached, flags.json));
          }
          const { attached } = yield* asCommand(verbs.attach({ thread, origin, focus }));
          if (flags.json) return yield* printJson(attached);
          yield* Console.log(describeAttach(attached));
        }),
      ),
    ),
  ),
);

/**
 * `detach`'s exit code when the TUI was kept because it is the user's (#177): not 1, so a Hook can
 * tell it from a failure, as `archive --if-idle` does.
 */
const DETACH_KEPT_EXIT_CODE = 2;

const describeDetach = (result: DetachRequestResult): string => {
  switch (result.outcome) {
    case "headless":
      return `${result.thread} is not Attached; nothing to close.`;
    case "closing":
      return `Closing ${result.thread}'s TUI; the Thread Detaches when it exits, and a turn it cut off continues Headless.`;
    case "kept":
      return `Left ${result.thread}'s TUI open: ${result.reason ?? "it is the human's"}`;
  }
};

const detachCommand = Command.make("detach", {
  thread: threadArgument,
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      `From a Hook: close the TUI even when the human opened it or typed in it. Without it, a Hook's or an agent's Detach of such a TUI leaves it open and exits with code ${DETACH_KEPT_EXIT_CODE}. Refused for agents. Off by default.`,
    ),
    Flag.withDefault(false),
  ),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Close the Thread's TUI, which Detaches it back to Headless as closing the TUI would: a turn it cut off continues Headless. A Headless Thread is left as it is, so the command is safe to repeat. Run from an agent's shell, it Detaches only that agent's own descendants.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(verbsOn(flags.thread, flags.project), ([verbs, thread]) =>
      verbs.detach({ thread, force: flags.force }).pipe(
        asCommand,
        Effect.flatMap(({ detached: result }) =>
          Effect.gen(function* () {
            yield* flags.json ? printJson(result) : Console.log(describeDetach(result));
            if (result.outcome === "kept") {
              return yield* new ExitCode({ code: DETACH_KEPT_EXIT_CODE });
            }
          }),
        ),
      ),
    ),
  ),
);

const sendCommand = Command.make("send", {
  thread: threadArgument,
  text: Argument.String("text").pipe(
    Argument.withDescription("The Message, or - to read it from stdin."),
  ),
  mode: Flag.Literals("mode", DeliveryMode.literals).pipe(
    Flag.withDescription(
      "Delivery mode for a busy Thread. queue (the default) delivers at its next turn; steer delivers into the running turn; interrupt stops the running turn, then delivers.",
    ),
    Flag.optional,
  ),
  after: Flag.String("after").pipe(
    Flag.withDescription(
      "Hold the Message in the Thread's Inbox this long, then send it, such as 30m, 2h or 1h30m. From an agent's shell, it may go to the agent's own Thread, to Wake it later. Stopping the Thread holds it with the rest of its Inbox; archiving the Thread fails it.",
    ),
    Flag.filterMap(
      (text) => Option.fromUndefinedOr(parseAfter(text)),
      (text) => `--after takes a duration such as 30s, 10m, 2h or 1h30m, not ${text}.`,
    ),
    Flag.optional,
  ),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Send a Thread a Message from you, which resets its Wake budget. An idle Thread Wakes; a busy one gets it as --mode says. Reports the initial outcome; `show` and `peek` show later changes. Run from an agent's shell, it sends as that agent's Thread instead, and resets nothing.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(
      Effect.all([textOrStdin(flags.text, "The Message"), verbsOn(flags.thread, flags.project)]),
      ([body, [verbs, to]]) =>
        verbs
          .send({
            to,
            body,
            mode: Option.getOrUndefined(flags.mode),
            afterMs: Option.getOrUndefined(flags.after),
          })
          .pipe(
            asCommand,
            Effect.flatMap(({ thread, sent }) =>
              flags.json
                ? printJson({ thread: qualified(thread), threadId: thread.id, ...sent })
                : Console.log(describeSend(thread, sent)),
            ),
          ),
    ),
  ),
);

const firstLine = (text: string) => {
  const line = text.split("\n")[0]!;
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
};

const FAILURE_CLASS: Record<FailureClass, string> = {
  "usage-limit": "usage limit",
  credentials: "credentials",
  billing: "billing",
  thread: "Thread-specific",
  transient: "transient error",
  unknown: "unknown error",
};

/**
 * Why a turn failed, or undefined when nothing is known. The reset time is UTC, as every time
 * the CLI prints, and dated only when it falls on another day than `at`.
 */
const formatFailure = (failure: FailureView | null | undefined, at: string) => {
  if (failure == null) return undefined;
  // Claude names an error it cannot class `unknown` too.
  const label = failure.label === failure.class ? null : failure.label;
  if (failure.class === "unknown" && label === null) return undefined;
  const { resetsAt } = failure;
  const reset = resetsAt === null ? "" : `, resets ${resetText(resetsAt, at)}`;
  return `${FAILURE_CLASS[failure.class]}${label === null ? "" : ` (${label})`}${reset}`;
};

/** Why a turn failed, and its final text's first line. */
const turnSummary = (failure: string | undefined, line: string | undefined) =>
  [failure, line].filter((part) => part !== undefined).join("; ");

/** One of `regent show`'s recent turns. */
export const formatTurn = (turn: TurnView, party: (id: string | undefined) => string) => {
  const summary = turnSummary(
    formatFailure(turn.failure, turn.endedAt ?? turn.startedAt),
    turn.finalText === null ? undefined : firstLine(turn.finalText),
  );
  return `${turn.startedAt}  ${turn.status} (${party(turn.origin)})${summary === "" ? "" : `: ${summary}`}`;
};

/** Why an Inbox waits for its paused Account (#421), and until when. */
const accountWait = (paused: AccountPause) =>
  `waits for Account ${paused.account}, paused at its usage limit ${
    paused.basis === "fallback"
      ? `until about ${paused.until}`
      : paused.basis === "far"
        ? `with no automatic resume (it resets at ${paused.until})`
        : `until ${paused.until}`
  }`;

const clock = (at: string) => localClock(new Date(at));

/** A reset time to the minute, with its date only when it isn't `at`'s day. */
const resetText = (resetsAt: string, at: string): string => {
  const reset = new Date(resetsAt);
  const day = localDate(reset);
  return `${day === localDate(new Date(at)) ? "" : `${day} `}${localClock(reset).slice(0, 5)}`;
};
const count = (ids: ReadonlyArray<string> | undefined) => ids?.length ?? 0;

/** What a settle verdict means for the Messages (#413). */
const SETTLED: Readonly<Record<DeliveryVerdict, string>> = {
  read: "read by the Harness",
  unread: "never read, so back in the Inbox",
  unknown: "regent can't tell whether the Harness read them, so they go again as a possible repeat",
  lost: "its session is lost, so back in the Inbox for a new one",
};

/** One Peek event as a line, or undefined to skip it. `party` names senders and origins. */
export const formatPeek = (
  event: PeekEvent,
  party: (id: string | undefined) => string,
): string | undefined => {
  if (event.type === "snapshot") {
    return `Peeking at ${event.thread}: ${event.turnState}${event.pid === null ? ", no process" : `, pid ${event.pid}`}, ${event.inbox.length} in Inbox${event.paused === undefined ? "" : `, which ${accountWait(event.paused)}`}. Ctrl-C stops.`;
  }
  if (event.type === "activity") {
    switch (event.kind) {
      case "tool-started":
        return `           tool ${event.tool} ${event.summary}`;
      case "tool-ended":
        return `           tool ${event.tool} ${event.isError ? "failed" : "done"}`;
      case "text":
        return `           ${event.text.replaceAll("\n", "\n           ")}`;
      case "awaiting-tool-boundary":
        return `           stopping the turn at its next tool boundary`;
    }
  }
  if (event.type === "dropped")
    return `           … ${event.count} event(s) dropped: Peek fell behind`;
  const time = clock(event.at);
  switch (event.type) {
    case "message":
      return `${time} Message from ${party(event.sender)} (${event.outcome}): ${String(event.body).split("\n")[0]}`;
    case "delivering":
      return `${time} delivering ${count(event.messageIds)} Message(s)`;
    case "steering":
      return `${time} steering ${count(event.messageIds)} Message(s) into the running turn`;
    case "outcome":
      return `${time} ${count(event.messageIds)} Message(s) now ${event.outcome}`;
    case "sent":
      return `${time} sent ${count(event.messageIds)} Message(s) to the Harness${event.possibleRepeat === true ? ", marked as a possible repeat" : ""}`;
    case "settled":
      return `${time} ${count(event.messageIds)} Message(s) the gone process was sent: ${event.verdict === undefined ? "settled" : SETTLED[event.verdict]}`;
    case "accepted":
      return `${time} prompt accepted by the Harness`;
    case "delivered":
      return `${time} delivered ${count(event.messageIds)} Message(s)`;
    case "messages-failed":
      return `${time} ${count(event.messageIds)} Message(s) failed: ${event.reason}`;
    case "turn-started":
      return `${time} turn started (${party(event.origin)})`;
    case "turn-ended": {
      const summary = turnSummary(
        formatFailure(event.failure, event.at),
        typeof event.finalText === "string" ? event.finalText.split("\n")[0] : undefined,
      );
      return `${time} turn ${event.outcome}${summary === "" ? "" : `: ${summary}`}`;
    }
    case "process-started":
      return `${time} Headless process started, pid ${event.pid}`;
    case "process-exited":
      return `${time} Headless process exited: ${event.detail}`;
    case "session-changed":
      return `${time} session is now ${event.sessionRef}`;
    case "session-replaced":
      return `${time} session ${event.previous} could not be resumed; the next start opens a new one`;
    case "session-held":
      return `${time} session ${event.sessionRef} could not be resumed but may be live: held`;
    case "held":
      return `${time} ${count(event.messageIds)} Message(s) held: the Wake budget is spent`;
    case "wake-spent":
      return `${time} Wake budget spent: ${event.count}`;
    case "wake-reset":
      return `${time} Wake budget reset`;
    case "approval-requested":
      return `${time} Approval ${event.approvalId} requested for ${event.tool}`;
    case "approval-answered":
      return `${time} Approval ${event.approvalId} ${event.decision === "allow" ? "approved" : "denied"}`;
    case "approval-expired":
      return `${time} Approval ${event.approvalId} expired: ${event.reason}`;
    case "subagent-started":
    case "subagent-ended":
      return undefined;
  }
};

const peekCommand = Command.make("peek", {
  thread: threadArgument,
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Tail a Thread's live events: turns, Messages, and tool activity. Read-only; Ctrl-C stops.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const target = yield* resolveThread(daemon, flags.thread, flags.project);
        const party = yield* partyHere;
        yield* daemon.subscribe(ThreadPeek, { threadId: target.id }).pipe(
          Stream.runForEach((event) => {
            if (flags.json) return printJson(event);
            const line = formatPeek(event, party);
            return line === undefined ? Effect.void : Console.log(line);
          }),
        );
      }),
    ),
  ),
);

const budgetCommand = Command.make("budget", {
  thread: threadArgument,
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription(
      "Reset the Wake budget to full and deliver the Messages it held, as messaging the Thread does. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a Thread's Wake budget: how many unsolicited Messages may still Wake it before you next speak to it, and how many it holds. --reset resets it.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      flags.reset ? requireHuman("reset a Wake budget") : Effect.void,
      withDaemon((daemon) =>
        Effect.gen(function* () {
          const target = yield* resolveThread(daemon, flags.thread, flags.project);
          const name = qualified(target);
          if (!flags.reset) {
            const budget = {
              thread: name,
              threadId: target.id,
              left: target.wakeBudgetLeft,
              budget: target.wakeBudget,
              held: target.heldCount,
            };
            return yield* flags.json
              ? printJson(budget)
              : Console.log(
                  `${name}: Wake budget ${budget.left} of ${budget.budget} left, ${budget.held} Message(s) held.${budget.held === 0 ? "" : ` \`regent budget ${name} --reset\` releases them.`}`,
                );
          }
          const reset = yield* daemon.dispatch(WakeBudgetReset, {}, { threadId: target.id });
          yield* flags.json
            ? printJson({ thread: name, threadId: target.id, ...reset })
            : Console.log(
                `${name}: Wake budget reset to ${reset.left}; ${reset.released} held Message(s) released.`,
              );
        }),
      ),
    ),
  ),
);

/** How a field reads in `regent roles` when the Role leaves it out. */
const UNSET: Readonly<Record<string, string>> = {
  harness: "the Creator's, unless in another Project or under another Parent; else the Project's",
  model:
    "the Creator's, unless in another Project or under another Parent; else the Project's; else the Harness's own",
  permission_mode:
    "the Creator's, unless in another Project or under another Parent; else the Project's",
  isolation: "shared",
  layout: "the Project's",
};

const showValue = (value: unknown) =>
  typeof value === "string"
    ? value.includes("\n")
      ? `${JSON.stringify(value.split("\n")[0])}…`
      : value
    : JSON.stringify(value);

const rolesCommand = Command.make("roles", { project: projectFlag, json: jsonFlag }).pipe(
  Command.withDescription(
    "List the Roles a Project's Threads can start from, and where each field came from: a global Role file, the Project file, or built in. A bad Role is listed as disabled, with the file, key, and problem.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const list = yield* daemon.query(RoleList, yield* scopeOf(flags.project));
        if (flags.json) return yield* printJson(list);
        const lines: Array<string> = [
          list.project === null
            ? "Global Roles (run inside a Project's directory, or pass --project, to see its Roles):"
            : list.projectProblem === undefined
              ? `Roles ${scopePhrase(list.project)}:`
              : `Project ${list.project} is disabled by an invalid config file, so only global Roles are listed. ${list.projectProblem}`,
        ];
        for (const role of list.roles) {
          const description = role.fields.description?.value;
          lines.push(
            "",
            `${role.name}${role.default ? " (default)" : ""}${description === undefined ? "" : `: ${String(description)}`}`,
          );
          const rows: Array<Array<string>> = [];
          for (const [field, entry] of Object.entries(role.fields)) {
            if (field === "description" || entry === undefined) continue;
            rows.push([
              `  ${field}`,
              showValue(entry.value),
              entry.file === undefined ? entry.source : `${entry.source} (${entry.file})`,
            ]);
          }
          for (const [field, fallback] of Object.entries(UNSET)) {
            if (!(field in role.fields)) rows.push([`  ${field}`, `(${fallback})`, "-"]);
          }
          lines.push(table(rows));
        }
        if (list.problems.length > 0) {
          lines.push("", "Disabled:");
          for (const problem of list.problems) {
            lines.push(
              `  ${problem.role}: ${problem.file}: ${problem.key === undefined ? "" : `${problem.key}: `}${problem.problem}`,
            );
          }
        }
        yield* Console.log(lines.join("\n"));
      }),
    ),
  ),
);

/** `regent delegate --targets` could not be read, or is not a list of targets. */
class InvalidTargets extends Schema.TaggedError<InvalidTargets>()("InvalidTargets", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** The `--targets` file, relative to the cwd, or stdin for `-`, as JSON. */
const readTargets = Effect.fn("cli/threads.readTargets")(function* (path: string) {
  const { cwd } = yield* CliHost;
  const text = yield* (
    path === FROM_STDIN
      ? readStdin
      : (yield* FileSystem.FileSystem).readFileString((yield* Path.Path).resolve(cwd, path))
  ).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.fail(
          new InvalidTargets({ reason: `Cannot read --targets ${path}: ${error.message}` }),
        ),
    }),
  );
  return yield* decodeJson(text).pipe(
    Effect.mapError(
      (error) => new InvalidTargets({ reason: `--targets ${path} is not JSON: ${error.message}` }),
    ),
  );
});

const delegateCommand = Command.make("delegate", {
  tasks: Argument.String("task").pipe(
    Argument.withDescription(
      "The task. The Child starts with only this, as a Request. Several tasks make several Children, one per task, sharing the flags, as one Batch. A single task of - is read from stdin.",
    ),
    Argument.variadic(),
  ),
  project: projectFlag,
  targets: Flag.String("targets").pipe(
    Flag.withDescription(
      'A JSON file (or - for stdin) listing targets in regent_delegate\'s shape: [{"task", "role", "name", "isolation", "overrides"}]. The flags and a single task are every target\'s defaults.',
    ),
    Flag.optional,
  ),
  wake: Flag.Literals("wake", WakePolicy.literals).pipe(
    Flag.withDescription(
      "How a Batch's Replies reach you or the Parent: all, together once every Child has ended, or each, one at a time as they come. Defaults to all.",
    ),
    Flag.optional,
  ),
  role: Flag.String("role").pipe(
    Flag.withDescription(
      "The Role to start the Child from (`regent roles` lists them). Defaults to the Project's default_role, else general.",
    ),
    Flag.optional,
  ),
  parent: Flag.String("parent").pipe(
    Flag.withDescription(
      "A Thread to be the Child's Parent, in any Project or none (name, project/name, ~/name, or id): the Child is created in its Project, or outside any Project in its directory, and the Parent gets the Reply. Without it, the Child has no Parent and its Reply comes to your Inbox; from an agent's shell, the agent is the Parent.",
    ),
    Flag.optional,
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription(
      "The Child's name, with one target only. Defaults to the Role name plus a counter.",
    ),
    Flag.optional,
  ),
  isolation: Flag.Literals("isolation", Isolation.literals).pipe(
    Flag.withDescription(
      "shared: the Parent's Workspace (the Project's directory without --parent). isolated: its own, from the Project's Workspace provider (git-worktree unless configured); outside any Project, refused. Defaults to the Role's.",
    ),
    Flag.optional,
  ),
  harness: Flag.Literals("harness", BUILT_IN_HARNESS_NAMES).pipe(
    Flag.withDescription(
      "Harness. Defaults to the Role's, else the Creator's when it is the Parent, else the Project's.",
    ),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription(
      "Model. Defaults to the Role's, else the Creator's when it is the Parent, else the Project's, else the Harness's own.",
    ),
    Flag.optional,
  ),
  permissionMode: Flag.Literals("permission-mode", PermissionMode.literals).pipe(
    Flag.withDescription(
      "Permission mode. Defaults to the Role's, else the Creator's when it is the Parent, else the Project's.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Delegate a task: create a Child Thread from a Role and send it a Request. The Child's final message, once it has nothing outstanding, is its Reply: to the Parent with --parent, else to your Inbox. Several tasks, or --targets, delegate several at once as one Batch. Your own Delegates may set any Role field and are not limited by max_delegate_depth or max_live_children. From an agent's shell, the agent delegates as itself: capped by its mode and limited as its Parent's own Delegate.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      // stdin can be read once, for one text.
      if (flags.tasks.includes(FROM_STDIN)) {
        if (flags.tasks.length > 1) {
          return yield* new InvalidStdinText({
            reason: "A task of - is read from stdin, so it must be the only task.",
          });
        }
        if (Option.isSome(flags.targets) && flags.targets.value === FROM_STDIN) {
          return yield* new InvalidStdinText({
            reason:
              "--targets - and a task of - both read stdin, which holds one. Give the targets in a file, or the task as text.",
          });
        }
      }
      const listed = Option.isSome(flags.targets)
        ? parseDelegateArgs({ targets: yield* readTargets(flags.targets.value) }, "--targets")
        : undefined;
      if (listed !== undefined && "problem" in listed) {
        return yield* new InvalidTargets({ reason: listed.problem });
      }
      // With --targets, a single task is every target's default; several tasks are targets.
      if (listed !== undefined && flags.tasks.length > 1) {
        return yield* new InvalidTargets({
          reason: "Give the targets either as tasks or in --targets, not both.",
        });
      }
      if (listed === undefined && flags.tasks.length === 0) {
        return yield* new InvalidTargets({ reason: "Give a task, or --targets." });
      }
      const task =
        flags.tasks.length === 1 ? yield* textOrStdin(flags.tasks[0]!, "The task") : undefined;
      const targets =
        listed?.targets ??
        (flags.tasks.length > 1 ? flags.tasks.map((task) => ({ task })) : undefined);
      const verbs = yield* shellVerbs;
      // From an agent's shell, the agent delegates as itself, capped: under itself, or under the
      // Thread --parent names in any Project, within that Parent's limits (#226).
      const { delegated, parentId } = yield* verbs
        .delegate({
          where: yield* scopeOf(flags.project),
          parent: Option.isSome(flags.parent)
            ? yield* threadRef(flags.parent.value, flags.project)
            : undefined,
          task,
          targets,
          wake: Option.getOrUndefined(flags.wake),
          role: Option.getOrUndefined(flags.role),
          name: Option.getOrUndefined(flags.name),
          isolation: Option.getOrUndefined(flags.isolation),
          overrides: {
            harness: Option.getOrUndefined(flags.harness),
            model: Option.getOrUndefined(flags.model),
            permissionMode: Option.getOrUndefined(flags.permissionMode),
          },
        })
        .pipe(
          Effect.scoped,
          Effect.catchTags({
            ParentUnresolved: (failure) => Effect.fail(parentUnresolved(failure)),
            DelegateUnfinished: (failure) => Effect.fail(failure.error),
          }),
        );
      if (flags.json) return yield* printJson(delegated);
      yield* Console.log(formatDelegate(delegated, parentId === undefined ? "human" : "parent"));
    }),
  ),
);

/** `regent delegate`'s text. A Batch's failed target says why (#149). */
export const formatDelegate = (result: FinishedDelegate, to: "human" | "parent"): string => {
  const describe = (child: DelegatedChild) => {
    const thread = child.thread;
    return [
      `Delegated Request ${child.requestId} to ${qualified(thread)} (${thread.id}), from Role ${thread.role}: ${thread.harness}, model ${modelLabel(thread.model, thread.harness)}, Permission mode ${thread.permissionMode}${thread.steppedDownFrom === undefined ? "" : ` (stepped down from ${thread.steppedDownFrom})`}.`,
      `Workspace: ${child.workspace.path} (${child.workspace.isolation}${child.workspace.branch === null ? "" : `, branch ${child.workspace.branch}`}).${child.workspace.note === undefined ? "" : ` ${child.workspace.note}`}`,
    ];
  };
  const goes =
    to === "human"
      ? { one: "comes to", many: "come to", where: "your Inbox (`regent inbox`)" }
      : { one: "goes to", many: "go to", where: "its Parent" };
  const lists = "`regent requests` lists open Requests.";
  if (!("children" in result)) {
    return [
      ...describe(result),
      ...noProjectLine(result.thread),
      `Its Reply ${goes.one} ${goes.where}. ${lists}`,
    ].join("\n");
  }
  const first = result.children.find((child) => !("failed" in child));
  return [
    `Batch ${result.batchId} (wake ${result.wake}):`,
    ...result.children.flatMap((child) =>
      "failed" in child ? [`Failed: ${child.failed}`] : describe(child),
    ),
    // A Batch's Children share one Parent, and so one Project or none.
    ...(first === undefined || "failed" in first ? [] : noProjectLine(first.thread, "They belong")),
    result.wake === "all"
      ? `The Replies ${goes.many} ${goes.where} together, once every Request has ended. ${lists}`
      : `Each Reply ${goes.one} ${goes.where} as it comes. ${lists}`,
  ].join("\n");
};

const requestAge = (seconds: number) =>
  seconds < 120
    ? `${seconds}s`
    : seconds < 7200
      ? `${Math.round(seconds / 60)}m`
      : `${Math.round(seconds / 3600)}h`;

const formatRequests = (
  shown: { readonly requests: ReadonlyArray<RequestView> } | BatchView,
  party: (id: string) => string,
): string => {
  const row = (request: RequestView, batch: ReadonlyArray<string>) => [
    request.id,
    ...batch,
    party(request.requester),
    party(request.responder),
    request.state,
    requestAge(request.ageSeconds),
    request.firstLine,
  ];
  if (!("wake" in shown)) {
    return table([
      ["ID", "BATCH", "FROM", "TO", "STATE", "AGE", "TASK"],
      ...shown.requests.map((request) => row(request, [request.batchId ?? "-"])),
    ]);
  }
  const open = shown.requests.filter((request) => request.state === "open").length;
  return [
    `Batch ${shown.batchId} from ${party(shown.requester)}, wake ${shown.wake}: ${shown.complete ? "complete." : `${open} of ${shown.requests.length} Requests open.`}`,
    table([
      ["ID", "FROM", "TO", "STATE", "AGE", "TASK"],
      ...shown.requests.map((request) => row(request, [])),
    ]),
  ].join("\n");
};

const requestsCommand = Command.make("requests", {
  id: Argument.String("id").pipe(
    Argument.withDescription(
      "A Batch id: show that Batch, its Wake policy, and every Request in it. A Request id shows that Request.",
    ),
    Argument.optional,
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Include Requests that ended. Off by default."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List open Requests across the fleet: who asked whom, how long ago, the task's first line, and the Batch each was sent in.",
  ),
  Command.withHandler((flags) =>
    // From an agent's shell, only that agent's own outgoing Requests.
    Effect.flatMap(shellVerbs, (verbs) =>
      Effect.gen(function* () {
        const party = yield* partyHere;
        if (Option.isSome(flags.id)) {
          const view = yield* verbs.showRequest(flags.id.value);
          if (flags.json) return yield* printJson(view);
          return yield* Console.log(
            formatRequests("requests" in view ? view : { requests: [view] }, party),
          );
        }
        const shown = yield* verbs.listRequests({ all: flags.all });
        if (flags.json) return yield* printJson(shown);
        if (shown.requests.length === 0) {
          return yield* Console.log(flags.all ? "No Requests." : "No open Requests.");
        }
        yield* Console.log(formatRequests(shown, party));
      }).pipe(Effect.scoped),
    ),
  ),
);

const answerCommand = Command.make("answer", {
  question: Argument.String("question").pipe(
    Argument.withDescription(
      "The Question's id, as `regent requests` or `regent attention` shows it.",
    ),
  ),
  answer: Argument.String("answer").pipe(
    Argument.withDescription("The answer, sent to the Child, or - to read it from stdin."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Answer a Question a Thread asked with regent_ask. The first answer wins, the Parent's or yours; a later one is refused. The answer Wakes the Thread that asked.",
  ),
  Command.withHandler((flags) =>
    // From an agent's shell, it answers as that agent, which must be the Parent asked.
    Effect.flatMap(
      Effect.all([textOrStdin(flags.answer, "The answer"), shellVerbs, CliHost]),
      ([answer, verbs, { env }]) =>
        verbs.answer({ questionId: flags.question, answer }).pipe(
          Effect.scoped,
          Effect.catchTags({
            WrongSpeaker: (error) => Effect.fail(answerRefusal(env, error)),
            NoSuchQuestion: (error) => Effect.fail(answerRefusal(env, error)),
          }),
          Effect.flatMap((result) =>
            flags.json
              ? printJson(result)
              : Console.log(
                  `Answered ${result.questionId}: ${result.child} gets your answer and Wakes for it.`,
                ),
          ),
        ),
    ),
  ),
);

const workspaceRmCommand = Command.make("rm", {
  thread: threadArgument,
  project: projectFlag,
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Remove it even with uncommitted files, and delete its branch even if unmerged. Their work is lost. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Remove an archived Thread's isolated Workspace that archiving kept, and resolve its Attention item. Without --force, a Workspace with uncommitted files stays, and its branch is deleted only if merged.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      requireHuman("remove a Workspace"),
      withDaemon((daemon) =>
        Effect.gen(function* () {
          const { ref, where } = yield* threadRef(flags.thread, flags.project);
          const found = yield* daemon.query(WorkspaceFind, {
            ref,
            ...(where.project === undefined ? {} : { project: where.project }),
          });
          yield* daemon.dispatch(
            WorkspaceRemove,
            { force: flags.force },
            { threadId: found.threadId },
          );
          const status = yield* settledWorkspace(daemon.subscribe, found.threadId);
          if (flags.json) yield* printJson({ ...status, thread: found.thread });
          if (status.state === "kept") {
            return yield* new WorkspaceKept({
              reason: `${found.thread}'s Workspace was kept. ${status.reason ?? ""}\nPass --force to discard it.`,
            });
          }
          if (!flags.json) {
            yield* Console.log(`Removed ${found.thread}'s Workspace ${status.path}.`);
          }
        }),
      ),
    ),
  ),
);

const workspaceCommand = Command.make("workspace").pipe(
  Command.withDescription("Manage isolated Workspaces."),
  Command.withSubcommands([workspaceRmCommand]),
);

export const threadCommands = [
  newCommand,
  listCommand,
  showCommand,
  renameCommand,
  archiveCommand,
  stopCommand,
  attachCommand,
  detachCommand,
  setCommand,
  sendCommand,
  peekCommand,
  budgetCommand,
  rolesCommand,
  delegateCommand,
  requestsCommand,
  workspaceCommand,
  answerCommand,
] as const;
