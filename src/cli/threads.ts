/**
 * Thread commands: `create`, `list`, `show`, `rename`, `archive`, `stop`, `attach`, `detach`, `set`, `send`,
 * `peek`, `budget`, `roles`, `requests`, and `answer`.
 *
 * A command that speaks for this shell runs through the verbs module (`../client/Verbs.ts`) and
 * words its outcome; the rest map to one engine command or query. `--json` prints the daemon's
 * result, as t3code's thread CLI does (`apps/server/src/cli/thread.ts:905-908,1020-1068`, commit
 * 73c1866).
 *
 * Deviation: t3code's thread CLI calls one tool per command. A command here first resolves the
 * Thread with a query, because an engine command is addressed by Thread id.
 */
import type { DeliveryVerdict } from "../harness/HarnessDefinition.ts";
import { Argument, Command, Flag } from "effect/cli";
import * as Clock from "effect/Clock";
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
  type CreatedChild,
  parseCreateArgs,
  type ArchiveDetaching,
  type ArchiveDone,
  Fleet,
  RECENT_HUMAN_PROMPT_MS,
  type ListResult,
  type SettleResult,
  RoleList,
  ThreadList,
  ThreadResolve,
  ThreadShow,
  type ThreadView,
  type TurnView,
  type SetResult,
  type ThreadMove,
  WakePolicy,
} from "../threads/operations.ts";
import type { FailureClass, FailureView } from "../headless/turnFailure.ts";
import {
  AttachDryRun,
  AttachOpened,
  type AttachResult,
  type ChosenLayout,
  type DetachRequestResult,
  whereTuiOpens,
} from "../attach/operations.ts";
import { type LayoutFailed, layoutNamesIn, type RexTooOld } from "../attach/Layout.ts";
import { defaultConfigDir } from "../config/Config.ts";
import { attachHere } from "../attach/wrapper.ts";
import { BUILT_IN_HARNESS_NAMES, BUILT_IN_HARNESSES } from "../harness/builtIn.ts";
import { effortLevelsHelp } from "../harness/effort.ts";
import {
  modeLabel,
  effortLabel,
  modelLabel,
  NO_PROJECT,
  PermissionMode,
  qualifiedName,
  ReplyTo,
  scopePhrase,
} from "../threads/vocabulary.ts";
import { Isolation } from "../roles/Roles.ts";
import {
  type FinishedCreate,
  settledWorkspace,
  WorkspaceKept,
} from "../workspaces/awaitWorkspace.ts";
import { WorkspaceFind, WorkspaceRemove } from "../workspaces/operations.ts";
import type { PendingWait } from "../waits/operations.ts";
import { commandLine, durationText } from "../waits/waits.ts";
import { type BatchView, RequestSummarize, type RequestView } from "../requests/operations.ts";
import { isArchived, isSettled, projectWhere, scopeFleet, type Where } from "../fleet/scope.ts";
import { applyFleetEvent, emptyFleet } from "../tui/fleetModel.ts";
import { CliHost, type CliHostShape, daemonClient, refuseInHookShell } from "./CliHost.ts";
import { followDaemon, Resubscribe } from "./follow.ts";
import { ExitCode, jsonFlag, localClock, localDate, localTime, printJson } from "./output.ts";
import {
  partyNamer,
  refusedInHookShell,
  ShellRefused,
  type ShellEnv,
  shellIdentity,
} from "./shellIdentity.ts";

/**
 * A Thread or project as typed, with the shell's `~` put back: unquoted, `~` reaches regent as
 * `$HOME`, which `--project` reads as no project (ADR-0016). `~/name` was the address of a Thread
 * outside any project before #750; put back, the resolver refuses it and names `:name`.
 */
const unexpandHome = (env: ShellEnv, value: string): string => {
  const home = env["HOME"];
  if (home === undefined || home === "") return value;
  if (value === home) return NO_PROJECT;
  const rest = value.startsWith(`${home}/`) ? value.slice(home.length + 1) : "";
  return rest !== "" ? `${NO_PROJECT}/${rest}` : value;
};

/** Read through `scopeOf` or `threadRef`, which put back the shell's `~`. */
export const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("Project name. Defaults to the project whose directory holds this one."),
  Flag.optional,
);

/**
 * `--project` on a command that addresses a Thread, gone with #780: `project:name` names its
 * project. Hidden, and kept only to refuse with the address it meant.
 */
export const goneProjectFlag = Flag.String("project").pipe(Flag.withHidden, Flag.optional);

/** `--project` given to a command that addresses a Thread (#780). */
class ProjectFlagGone extends Schema.TaggedError<ProjectFlagGone>()("ProjectFlagGone", {
  address: Schema.String,
}) {
  override get message(): string {
    return `--project no longer picks a Thread's project. Address the Thread as ${this.address}.`;
  }
}

/** Read through `threadRef`, which puts back the shell's `~`. */
export const threadArgument = Argument.String("thread").pipe(
  Argument.withDescription("Thread name, project:name, :name for one outside any project, or id."),
);

/** `--branch` (#750): an isolated workspace's branch when it is not the Thread's name. */
const branchFlag = (whose: string) =>
  Flag.String("branch").pipe(
    Flag.withDescription(
      `${whose} isolated workspace branch, when it differs from the Thread's name, which is the branch otherwise. A branch that exists is checked out; one a worktree already has is taken as the workspace, which archiving removes like any other; one that does not exist is made. Refused with shared isolation, and when another Thread or the main checkout has the branch.`,
    ),
    Flag.optional,
  );

const rexBlockFlag = Flag.String("rex-block").pipe(
  Flag.withDescription(
    "The Rex block the attach is asked from (its origin), which the layout may place the TUI beside. Defaults to this terminal's block (REX_BLOCK). A Rex action passes the block that had focus.",
  ),
  Flag.optional,
);

const hereFlag = Flag.Boolean("here").pipe(
  Flag.withDescription(
    "Run the Thread's TUI in this terminal instead of opening it through its layout. Closing the TUI detaches the Thread. Off by default.",
  ),
  Flag.withDefault(false),
);

const layoutFlag = Flag.String("layout").pipe(
  Flag.withDescription(
    "Open the TUI through this named layout for this attach, instead of the Thread's own or its project's: tab, a new Rex tab beside the origin's; float, a large floating layer over the origin's window; or a name from config.toml's [layouts], which may replace either. Not with --here. Defaults to the Thread's layout.",
  ),
  Flag.optional,
);

const dryRunFlag = Flag.Boolean("dry-run").pipe(
  Flag.withDescription(
    "Print the layout request an attach would send now, origin included, and the layout that would get it, without attaching. Off by default.",
  ),
  Flag.withDefault(false),
);

/** The Rex block this terminal is, when it is one. */
const ownBlock = (env: ShellEnv) => env["REX_BLOCK"] || undefined;

/** The attach's origin: `--rex-block`, else this terminal's own Rex block. */
const originOf = (rexBlock: Option.Option<string>) =>
  CliHost.useSync(({ env }) => Option.getOrUndefined(rexBlock) ?? ownBlock(env));

/** `--here` or `--layout` with `--no-attach` on `regent create`: each opens the TUI. */
class TuiFlagWithNoAttach extends Schema.TaggedError<TuiFlagWithNoAttach>()("TuiFlagWithNoAttach", {
  flag: Schema.String,
}) {
  override get message(): string {
    return `${this.flag} says where the new Thread's TUI opens, and --no-attach leaves it closed. Give one of them.`;
  }
}

/** `regent create --layout` names no layout, so the Thread is not created (#782). */
class UnknownLayout extends Schema.TaggedError<UnknownLayout>()("UnknownLayout", {
  layout: Schema.String,
  names: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `No layout is named "${this.layout}". The layouts are ${this.names.join(", ")}; config.toml's [layouts] names more.`;
  }
}

/** `regent set` with both `--effort` and `--clear-effort`. */
class EffortConflict extends Schema.TaggedError<EffortConflict>()("EffortConflict", {}) {
  override get message(): string {
    return "Pass --effort or --clear-effort, not both.";
  }
}

const refuseEffortConflict = (conflict: boolean): Effect.Effect<void, EffortConflict> =>
  conflict ? Effect.fail(new EffortConflict()) : Effect.void;

/** A Thread's effort as a confirmation shows it: only when it has one (#808). */
const effortPart = (effort: string | null | undefined) =>
  effort == null ? "" : `, effort ${effort}`;

/** `--dry-run` with `--here`, which opens no layout. */
class DryRunWithHere extends Schema.TaggedError<DryRunWithHere>()("DryRunWithHere", {}) {
  override get message(): string {
    return "--here opens no layout, so --dry-run has no layout request to show. Leave out --here.";
  }
}

/**
 * The Thread is attached in a Rex block that Rex has closed (#493). A tab closed in the Rex app
 * keeps its TUI running, unseen, so the close can be undone; the daemon's watch closes that TUI
 * within seconds, and the Thread is headless once it exits.
 */
class AttachedInClosedBlock extends Schema.TaggedError<AttachedInClosedBlock>()(
  "AttachedInClosedBlock",
  { thread: Schema.String, block: Schema.String },
) {
  override get message(): string {
    return `${this.thread} is still attached to a TUI in Rex ${this.block}, which was closed, so there is nothing to focus. Regent is closing that TUI, which detaches the Thread within a few seconds; run regent attach again then.`;
  }
}

/** Fails when an attach found the Thread attached in a block that Rex no longer has open. */
const refuseClosedBlock = Effect.fn("cli/threads.refuseClosedBlock")(function* (
  attach: AttachResult,
) {
  if (attach.block === undefined) return;
  if (attach.outcome !== "focused" && attach.outcome !== "attached") return;
  const { rex } = yield* CliHost;
  // When Rex cannot say, the daemon's answer stands.
  const open = yield* rex.blockOpen(attach.block).pipe(Effect.orElseSucceed(() => true));
  if (!open) {
    return yield* new AttachedInClosedBlock({ thread: attach.thread, block: attach.block });
  }
});

/** The attach's layout failed, so its TUI did not open (#534): the `attach-failed` item's words. */
class AttachLayoutFailed extends Schema.TaggedError<AttachLayoutFailed>()("AttachLayoutFailed", {
  summary: Schema.String,
  hint: Schema.String,
}) {
  override get message(): string {
    return `${this.summary} ${this.hint}`;
  }
}

/** The attach ended before its layout opened its pane, such as by `regent detach`. */
class AttachEndedEarly extends Schema.TaggedError<AttachEndedEarly>()("AttachEndedEarly", {
  thread: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.thread}'s attach ended before its TUI opened: ${this.detail}.`;
  }
}

/**
 * Waits until an attach's layout has opened its pane, and fails with why when it could not (#534).
 * A hook's attach does not wait: a pre-start hook holds the Thread's queue, which the layout runs
 * in, and a failure raises `attach-failed` for it, as for a click.
 */
const awaitLayout = Effect.fn("cli/threads.awaitLayout")(function* (
  threadId: string,
  attach: AttachResult,
) {
  if (attach.outcome !== "attaching" || attach.attachId === undefined) return;
  const { env } = yield* CliHost;
  if (shellIdentity(env).kind === "hook") return;
  const { attachId } = attach;
  const outcome = yield* withDaemon((daemon) =>
    daemon.subscribe(AttachOpened, { threadId, attachId }).pipe(Stream.runHead),
  );
  if (Option.isNone(outcome)) return;
  const ended = outcome.value;
  if (ended.state === "failed") {
    return yield* new AttachLayoutFailed({ summary: ended.summary, hint: ended.hint });
  }
  if (ended.state === "ended") {
    return yield* new AttachEndedEarly({ thread: attach.thread, detail: ended.detail });
  }
});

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
): Effect.Effect<void, DryRunWithHere | ShellRefused | LayoutFailed | RexTooOld, CliHost> =>
  here && dryRun ? Effect.fail(new DryRunWithHere()) : refuseHereInHookShell(here);

/**
 * `--here` runs a TUI in this terminal, which a hook has none of. In a Rex block, the
 * daemon's watch asks Rex whether the block is open, which an old Rex cannot answer, so an old Rex
 * is refused before any attach starts (#755). A layout's attach is checked by the daemon.
 */
const refuseHereInHookShell = (here: boolean) =>
  here
    ? refuseInHookShell("run a Thread's TUI with --here").pipe(
        Effect.andThen(
          CliHost.use(({ env, rex }) =>
            ownBlock(env) === undefined ? Effect.void : rex.supported,
          ),
        ),
      )
    : Effect.void;

/**
 * `regent create`'s `--here` and `--layout`, checked before anything is created: not with
 * `--no-attach`, not together, and `--here` not in a hook's shell. Without `--attach`, each
 * needs the role's attach, which the daemon checks before it creates anything (#833).
 */
const checkTuiFlags = (
  here: boolean,
  noAttach: boolean,
  layout: boolean,
): Effect.Effect<
  void,
  TuiFlagWithNoAttach | InvalidTargets | ShellRefused | LayoutFailed | RexTooOld,
  CliHost
> =>
  noAttach && here
    ? Effect.fail(new TuiFlagWithNoAttach({ flag: "--here" }))
    : noAttach && layout
      ? Effect.fail(new TuiFlagWithNoAttach({ flag: "--layout" }))
      : here && layout
        ? Effect.fail(
            new InvalidTargets({
              reason:
                "--here runs the TUI in this terminal, so it opens no layout. Leave out --layout.",
            }),
          )
        : refuseHereInHookShell(here);

/**
 * Runs the TUI of an attach asked for `--here` in this terminal until it exits, or reports that
 * the Thread is attached elsewhere.
 */
const runHere = Effect.fn("cli/threads.runHere")(function* (
  daemon: DaemonClient,
  threadId: string,
  attach: AttachResult,
  json: boolean,
) {
  const { env, paths } = yield* CliHost;
  const ran = yield* attachHere(paths, daemon, threadId, attach, ownBlock(env));
  if (ran._tag === "Elsewhere") {
    yield* refuseClosedBlock(ran.attach);
    return yield* json ? printJson(ran.attach) : Console.log(describeAttach(ran.attach));
  }
  if (ran._tag === "CalledOff") {
    // A pane that hung up has no one to tell.
    if (!ran.hungUp) {
      yield* Console.error(
        `Called off before its TUI started: ${ran.attach.thread} keeps working headless.`,
      );
    }
    return yield* new ExitCode({ code: 1 });
  }
  if (ran.exit.code !== 0) return yield* new ExitCode({ code: ran.exit.code ?? 1 });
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
const threadIn = (thread: string, project: Option.Option<string>) =>
  CliHost.useSync((host) => ({
    ref: unexpandHome(host.env, thread),
    where: scopeIn(host, project),
  }));

/**
 * A Thread as typed, and where the command was run, which a bare name is resolved in. `goneProject` is
 * the hidden `--project` (#780): given, the command fails with the `project:name` it meant.
 */
export const threadRef = (thread: string, goneProject: Option.Option<string>) =>
  Option.isSome(goneProject)
    ? CliHost.useSync((host) => {
        const project = unexpandHome(host.env, goneProject.value);
        return `${project === NO_PROJECT ? "" : project}:${thread}`;
      }).pipe(Effect.flatMap((address) => Effect.fail(new ProjectFlagGone({ address }))))
    : threadIn(thread, Option.none());

/** The human, which `--parent` refuses: it names a Thread, and the human is none (#771). */
const HUMAN_PARENT = "human";

/** `--parent` and `--no-parent` that name no one parent. */
class InvalidParent extends Schema.TaggedError<InvalidParent>()("InvalidParent", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * The parent `--parent` or `--no-parent` asks for: a Thread, null for none, or undefined without
 * either. `human` is refused, with `forHuman` as the way to what it likely meant.
 */
const parentAsked = Effect.fn("cli/threads.parentAsked")(function* (
  flags: { readonly parent: Option.Option<string>; readonly noParent: boolean },
  forHuman = "",
) {
  if (Option.isNone(flags.parent)) return flags.noParent ? null : undefined;
  if (flags.noParent) {
    return yield* new InvalidParent({
      reason: "--parent names a parent and --no-parent asks for none. Give one of them.",
    });
  }
  if (flags.parent.value.trim() === HUMAN_PARENT) {
    return yield* new InvalidParent({
      reason: `--parent names a Thread, and the human is none. ${forHuman}For a Thread with no parent, give --no-parent.`,
    });
  }
  return yield* threadIn(flags.parent.value, Option.none());
});

/** A move's outcome, as `regent set` prints it: `alpha:lead -> none`. */
const moveLabel = ({ from, to }: ThreadMove) =>
  `${from?.thread ?? "none"} -> ${to?.thread ?? "none"}`;

/** `partyNamer` for this shell. */
const partyHere = CliHost.useSync(({ env }) => partyNamer(env));

export const withDaemon = Effect.fn("cli/threads.withDaemon")(function* <A, E, R>(
  use: (daemon: DaemonClient) => Effect.Effect<A, E, R>,
) {
  return yield* use(yield* daemonClient);
}, Effect.scoped);

/** The line that says new Threads have no project (ADR-0016), or none when they have one. */
const noProjectLine = (thread: ThreadView, subject: "It belongs" | "They belong" = "It belongs") =>
  thread.project === NO_PROJECT
    ? [
        `${subject} to no project, so only global roles, limits, and hooks apply, and ${subject === "It belongs" ? "it runs" : "they run"} in ${thread.cwd} for life.`,
      ]
    : [];

/** The `Workspace:` line `regent create` prints. */
const workspaceLine = (
  path: string,
  isolation: "shared" | "isolated",
  branch: string | null,
  note: string,
) => `Workspace: ${path} (${isolation}${branch === null ? "" : `, branch ${branch}`}).${note}`;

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
 * daemon is started. Each verb connects, or starts the daemon, itself.
 */
export const shellVerbs = Effect.gen(function* () {
  const host = yield* CliHost;
  const identity = shellIdentity(host.env);
  if (identity.kind === "refused") {
    return yield* new ShellRefused({ reason: identity.reason });
  }
  const speaker: Verbs.Speaker =
    identity.kind === "agent"
      ? identity.speaker
      : identity.kind === "unidentified"
        ? { kind: "human", unidentifiedAgent: true }
        : identity;
  return Verbs.make(speaker, (hello) =>
    connectOrStart(host.paths, { client: "cli", ...hello }, host.launcher),
  );
});

/** `shellVerbs`, and the Thread a command names, as `threadRef` reads it. */
const verbsOn = (thread: string, project: Option.Option<string>) =>
  Effect.all([shellVerbs, threadRef(thread, project)]);

/**
 * A reference that named no single Thread, as the daemon rejected it, so the text and `--json`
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

/** A create's parent that did not resolve, as the failure that stopped it. */
const parentUnresolved = (failure: ParentUnresolved) =>
  failure.error._tag === "ThreadNotFound" || failure.error._tag === "AmbiguousThread"
    ? unresolved(failure.error)
    : failure.error;

/**
 * The answer verb's own refusals: a hook's as any hook-forbidden command's in its shell
 * (ADR-0015), and a reference to something other than a question as the daemon rejects answering
 * it.
 */
export const answerRefusal = (env: ShellEnv, error: WrongSpeaker | NoSuchQuestion) =>
  error._tag === "WrongSpeaker"
    ? new ShellRefused({
        reason: refusedInHookShell(env, "answer a question") ?? error.message,
      })
    : new CallFailed({
        error: { code: "rejected", message: `No question ${error.reference}.` },
      });

const describeSend = (thread: ThreadView, sent: SendResult) => {
  const name = qualifiedName(thread);
  const later = `\`regent show ${name}\` or \`regent peek ${name}\` shows what happens to it.`;
  switch (sent.outcome) {
    case "woke":
      return `Message ${sent.messageId} woke ${name}, which runs a turn on it now.`;
    case "queued":
      return `Message ${sent.messageId} queued in ${name}'s inbox${sent.fallback === undefined ? "" : ` instead (${sent.fallback})`}: it is delivered when the current turn ends, with any other waiting Messages.`;
    case "held":
      return `Message ${sent.messageId} is held in ${name}'s inbox: its Wake budget is spent. \`regent budget ${name} --reset\` releases it. ${later}`;
    case "steer-requested":
      return `Message ${sent.messageId} is being steered into ${name}'s running turn. It counts as steered only once the harness reads it; otherwise it goes back to the inbox. ${later}`;
    case "interrupt-requested":
      return `Message ${sent.messageId} is interrupting ${name}'s running turn; it is delivered once the turn stops. ${later}`;
    case "delayed":
      return `Message ${sent.messageId} waits in ${name}'s inbox until ${sent.dueAt}, then goes as if sent then. ${later}`;
  }
};

/** A list as `regent list` prints it: settled Threads left out unless asked for, and counted (#511). */
type Listed = ListResult & { readonly settledHidden: number };

/**
 * The list in `where`, settled Threads left out unless `settled` asks for them, and counted. The
 * daemon is asked for every Thread in scope, so the count is of those this list would show.
 */
const listed = (list: ListResult, where: Where, settled: boolean): Listed => {
  const scoped = scopeFleet({ threads: list.threads, attention: [] }, { where, settled });
  return { ...list, threads: scoped.threads, settledHidden: scoped.settledHidden };
};

const printList = Effect.fn("cli/threads.printList")(function* (list: Listed, json: boolean) {
  if (json) return yield* printJson(list);
  for (const problem of list.problems) {
    yield* Console.error(`regent: Project disabled: ${problem}`);
  }
  if (list.threads.length === 0) {
    yield* Console.log(
      list.project === null ? "No Threads." : `No Threads ${scopePhrase(list.project)}.`,
    );
  } else {
    yield* Console.log(
      table([
        ["NAME", "PROJECT", "HARNESS", "MODE", "TURN", "INBOX", "WAKE BUDGET"],
        ...list.threads.map((thread) => [
          thread.name,
          thread.project,
          thread.harness,
          modeLabel(thread),
          thread.turnState,
          String(thread.inboxCount),
          String(thread.wakeBudgetLeft),
        ]),
      ]),
    );
  }
  const hidden = list.settledHidden;
  if (hidden > 0) {
    yield* Console.log(
      `${hidden} settled Thread${hidden === 1 ? "" : "s"} hidden; --settled lists ${hidden === 1 ? "it" : "them"}.`,
    );
  }
});

/** A list as `list --watch` compares it with the one it printed last. */
const encodeList = (list: Listed) => JSON.stringify(list);

/**
 * `list --watch` (#491): the list, then the list again each time it changes, read from the `fleet`
 * stream `regent tui` reads, until stdout closes. The first query names the scope, as `regent tui`
 * finds its own project (`homeProject`), and each change is the stream's fleet in that scope.
 */
const watchList = Effect.fn("cli/threads.watchList")(function* (
  first: ListResult,
  where: Where,
  flags: { readonly archived: boolean; readonly settled: boolean; readonly json: boolean },
) {
  const { archived, json } = flags;
  const { stdoutClosed } = yield* CliHost;
  let last = "";
  const print = (list: Listed) =>
    Effect.suspend(() => {
      const encoded = encodeList(list);
      if (encoded === last) return Effect.void;
      // Each list after the first stands apart from the one before.
      const gap = last === "" || json ? Effect.void : Console.log("");
      last = encoded;
      return Effect.andThen(gap, printList(list, json));
    });
  const follow = (daemon: DaemonClient) =>
    Effect.suspend(() => {
      // Each subscription starts with a snapshot, which replaces the fleet held.
      let fleet = emptyFleet;
      return daemon.subscribe(Fleet, { archived }).pipe(
        Stream.runForEach((event) => {
          fleet = applyFleetEvent(fleet, event);
          if (event.type === "dropped") return Effect.void;
          return print(listed({ ...first, threads: fleet.threads }, where, flags.settled));
        }),
        // The fleet stream runs until the daemon goes away.
        Effect.andThen(Effect.fail(new Resubscribe())),
      );
    });
  yield* print(listed(first, where, flags.settled));
  yield* followDaemon(follow).pipe(Effect.raceFirst(stdoutClosed));
});

const listCommand = Command.make("list", {
  project: projectFlag,
  all: Flag.Boolean("all").pipe(
    Flag.withDescription(
      "List every project's Threads, even inside a project's directory. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  archived: Flag.Boolean("archived").pipe(
    Flag.withDescription("Include archived Threads. Off by default."),
    Flag.withDefault(false),
  ),
  settled: Flag.Boolean("settled").pipe(
    Flag.withDescription(
      "Include settled Threads, with `settled` as their mode. Without it, the list leaves them out and ends with a line that counts them. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  descendantsOf: Flag.String("descendants-of").pipe(
    Flag.withDescription(
      "List only this Thread's children, their children, and so on, in every project. Name it as project:name to find it in another project.",
    ),
    Flag.optional,
  ),
  watch: Flag.Boolean("watch").pipe(
    Flag.withDescription(
      "Keep running: print the list, then print it again each time it changes, until stdout closes or Ctrl-C. With --json, each list is one line. A daemon restart does not end it. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List Threads with their project, harness, mode, turn state, inbox count, and Wake budget left. Inside a project's directory, lists that project's. With --json, a Thread's attach is null while it is headless, and its block is null until its TUI's Rex block is known.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const found = yield* withDaemon((daemon) =>
        Effect.gen(function* () {
          if (Option.isNone(flags.descendantsOf)) {
            const list = yield* daemon.query(ThreadList, {
              ...(yield* scopeOf(flags.project)),
              all: flags.all,
              archived: flags.archived,
            });
            return { list, where: projectWhere(list.project) };
          }
          // --project lists a project; the Thread's address names its own (#780).
          const { ref, where } = yield* threadRef(flags.descendantsOf.value, flags.project);
          const ancestor = yield* daemon.query(ThreadResolve, { ...where, ref });
          const list = yield* daemon.query(ThreadList, {
            all: true,
            archived: flags.archived,
          });
          return { list, where: { kind: "descendants", of: ancestor.id } satisfies Where };
        }),
      );
      const { list, where } = found;
      if (!flags.watch) return yield* printList(listed(list, where, flags.settled), flags.json);
      yield* watchList(list, where, flags);
    }),
  ),
);

/** A pending wait in `regent show` (#718): its id, how long it has run of its timeout, and its log. */
const waitLines = (wait: PendingWait, now: number) => {
  const ran = durationText(now - Date.parse(wait.startedAt));
  const limit = wait.timeoutMs === null ? "" : ` of ${durationText(wait.timeoutMs)}`;
  return [
    `    ${wait.id}  running ${ran}${limit}: ${commandLine(wait.command)}`,
    `      log        ${wait.logPath}`,
  ];
};

const showCommand = Command.make("show", {
  thread: threadArgument,
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a Thread's record, pending waits, harness session, lease holder, recent turns, recent Messages, and recent hook runs.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const party = yield* partyHere;
        const { ref, where } = yield* threadRef(flags.thread, flags.project);
        const thread = yield* daemon.query(ThreadShow, { ...where, ref });
        if (flags.json) return yield* printJson(thread);
        const now = yield* Clock.currentTimeMillis;
        const waits = thread.waits ?? [];
        const none = "(none)";
        yield* Console.log(
          [
            `Thread ${qualifiedName(thread)}${isArchived(thread) ? " (archived)" : isSettled(thread) ? " (settled)" : ""}`,
            `  id               ${thread.id}`,
            `  Project          ${thread.project === NO_PROJECT ? "none" : thread.project}`,
            `  Harness          ${thread.harness}`,
            `  model            ${modelLabel(thread.model, thread.harness)}`,
            ...(thread.effort == null ? [] : [`  effort           ${thread.effort}`]),
            `  Permission mode  ${thread.permissionMode}`,
            ...(thread.role === null ? [] : [`  Role             ${thread.role}`]),
            ...(thread.layout === null
              ? []
              : [
                  `  Layout           ${typeof thread.layout === "string" ? thread.layout : thread.layout.join(" ")}`,
                ]),
            `  cwd              ${thread.cwd}`,
            // The branch is the Thread's name (ADR-0019), so it is shown only when not (#780).
            ...(thread.workspace.provider === "shared" ||
            thread.workspace.branch === null ||
            thread.workspace.branch === thread.name
              ? []
              : [`  Branch           ${thread.workspace.branch}`]),
            // Its isolated workspace's pull requests, with their last-known state (#792).
            ...(thread.pullRequests ?? []).map(
              (pull) =>
                `  Pull request     ${pull.repo} #${pull.number} ${pull.state}  ${pull.url}`,
            ),
            `  Mode             ${thread.mode}`,
            `  turn state       ${thread.turnState}`,
            ...(thread.swap === undefined
              ? []
              : [`  Harness swap     ${swapLine(thread, thread.swap)}`]),
            ...(thread.returnsTo === undefined
              ? []
              : [
                  `  Harness swap     from ${thread.returnsTo.harness} (${thread.returnsTo.model ?? "its default model"}), which it goes back to if ${thread.harness} cannot start`,
                ]),
            ...thread.approvals.map(
              (approval) =>
                `    Approval ${approval.id} waits: ${approval.tool}${approval.title === null ? "" : ` (${approval.title})`}. \`regent approve ${approval.id}\` or \`regent deny ${approval.id}\`.`,
            ),
            ...(waits.length === 0
              ? []
              : [
                  `  Waits            ${waits.length}; \`regent cancel <wait-id>\` cancels one`,
                  ...waits.flatMap((wait) => waitLines(wait, now)),
                ]),
            `  Inbox            ${thread.inboxCount}${thread.heldCount === 0 ? "" : ` (${thread.heldCount} held by the Wake budget)`}`,
            ...(thread.paused === undefined ? [] : [`    ${accountWait(thread.paused)}`]),
            ...thread.delayed.map(
              (message) =>
                `    due ${message.dueAt}  from ${party(message.sender)}: ${firstLine(message.body)}`,
            ),
            `  Wake budget left ${thread.wakeBudgetLeft} of ${thread.wakeBudget}`,
            `  created          ${localTime(thread.createdAt)}`,
            // oxlint-disable-next-line regent/no-hand-written-thread-state -- prints the time, only when present.
            ...(thread.settledAt == null
              ? []
              : [`  settled          ${localTime(thread.settledAt)}`]),
            // oxlint-disable-next-line regent/no-hand-written-thread-state -- prints the time, only when present.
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
                  `  Attach           ${thread.attach.status}${thread.attach.block === null ? "" : `, Rex ${thread.attach.block}`}, ${thread.attach.shared ? "sharing the headless process" : `Adapter ${thread.attach.adapter ? "connected" : "not connected"}`}`,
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
                `    ${localTime(message.createdAt)}  from ${message.waitId === undefined ? party(message.sender) : `regent, for ${message.waitId}`}, ${message.outcome}, now ${message.status}${message.failure === null ? "" : ` (${message.failure})`}: ${firstLine(message.body)}`,
            ),
            `  recent hook runs ${thread.recentHookRuns.length === 0 ? none : ""}`,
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

export const resolveThread = (
  daemon: DaemonClient,
  thread: string,
  project: Option.Option<string>,
) =>
  Effect.flatMap(threadRef(thread, project), ({ ref, where }) =>
    daemon.query(ThreadResolve, { ...where, ref }),
  );

const renameCommand = Command.make("rename", {
  thread: threadArgument,
  name: Argument.String("new-name").pipe(Argument.withDescription("The new Thread name.")),
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Rename a Thread. The old name stops resolving at once; no redirect is kept. An isolated Thread's branch is renamed with it, in each repo, when the branch is its name, Regent made it, and it tracks no upstream; otherwise the branch keeps its name, and the output says so. Refused when the new name is taken as a branch.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(verbsOn(flags.thread, flags.project), ([verbs, thread]) =>
      verbs.rename({ thread, name: flags.name }).pipe(
        asCommand,
        Effect.flatMap(({ renamed }) =>
          flags.json
            ? printJson(renamed)
            : Console.log(
                [
                  `Renamed ${qualifiedName({ project: renamed.project, name: renamed.previousName })} to ${qualifiedName(renamed)} (${renamed.id}).`,
                  ...(renamed.branch === undefined
                    ? []
                    : renamed.branch.renamed
                      ? [
                          `Its branch ${renamed.branch.from} is now ${renamed.branch.to}, in each repo.`,
                        ]
                      : [renamed.branch.reason]),
                ].join(" "),
              ),
        ),
      ),
    ),
  ),
);

/**
 * `archive --if-idle`'s exit code when outstanding work kept the Thread live (#174), and `settle
 * --if-idle`'s when it kept the Thread in play (#511): not 1, so a script can tell it from a failure.
 */
const ARCHIVE_BUSY_EXIT_CODE = 2;

/** `regent archive`'s text. `target` is the Thread asked for, which `already-archived` names. */
const formatArchive = (
  result: ArchiveDone,
  target: ThreadView,
  detached: ReadonlyArray<ArchiveDetaching>,
  party: (sender: string) => string,
): ReadonlyArray<string> => [
  ...detached.map((closed) => `Closed ${closed.thread}'s TUI, which detached it.`),
  ...formatArchived(result, target, detached.length > 0, party),
];

const formatArchived = (
  result: ArchiveDone,
  target: ThreadView,
  closedTuis: boolean,
  party: (sender: string) => string,
): ReadonlyArray<string> => {
  if (result.outcome === "already-archived") {
    return [
      closedTuis
        ? `${qualifiedName(target)} (${target.id}) was archived by something else, such as a post-detach hook, once its TUI closed.`
        : `${qualifiedName(target)} (${target.id}) is already archived. Nothing changed.`,
    ];
  }
  if (result.outcome === "busy") {
    return [
      `Left ${qualifiedName(target)} (${target.id}) live: it has work outstanding.`,
      ...result.busy.map((item) => `  ${item.reason}`),
      ...(result.busy.some((item) => item.kind === "in-use")
        ? ["Archive it with --force to close that TUI anyway."]
        : []),
    ];
  }
  const failed = result.failedMessages;
  return [
    ...result.archived.map(
      (thread) =>
        `Archived ${qualifiedName(thread)} (${thread.id}). Read it with \`regent show ${thread.id}\`.`,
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
      `Archive only if the Thread and every Thread below it are idle, with nothing in their inboxes and no open Requests either way, and, without --force, none is attached with a turn the human typed in its TUI running in the last ${RECENT_HUMAN_PROMPT_MS / 60_000} minutes, nor, from a hook or an agent, attached at all. Otherwise archive nothing, say why, and exit with code ${ARCHIVE_BUSY_EXIT_CODE}. A Thread already archived succeeds unchanged, so a script that may run twice names the Thread by id: a name stops resolving once its Thread is archived. Off by default.`,
    ),
    Flag.withDefault(false),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Close the TUIs of attached Threads, even one the human opened or typed in, then archive. Without it, an attached Thread refuses a hook's or an agent's archive, and --if-idle leaves live a Thread the human typed in recently. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Archive a Thread and every Thread below it. It is never deleted: `regent show <id>` still reads it, and its name is free. Your archive closes an attached Thread's TUI first, as `regent detach` does, and archives nothing if it does not close. An agent's archive closes a TUI only with --force.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(verbsOn(flags.thread, flags.project), ([verbs, thread]) =>
      verbs.archive({ thread, ifIdle: flags.ifIdle, force: flags.force }).pipe(
        asCommand,
        Effect.flatMap(({ thread: target, archived: result, detached }) =>
          Effect.gen(function* () {
            if (flags.json)
              yield* printJson(detached.length === 0 ? result : { ...result, detached });
            else {
              for (const line of formatArchive(result, target, detached, yield* partyHere)) {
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

/** `regent settle`'s text (#511). `target` is the Thread asked for. */
const formatSettle = (result: SettleResult, target: ThreadView): ReadonlyArray<string> => {
  const named = `${qualifiedName(target)} (${target.id})`;
  if (result.outcome === "already-settled")
    return [`${named} is already settled. Nothing changed.`];
  if (result.outcome === "busy") {
    return [
      `Left ${named} in play: it has work outstanding.`,
      ...result.busy.map((item) => `  ${item.reason}`),
    ];
  }
  return [
    `Settled ${named}. \`regent list\` leaves it out until a Message wakes it or you unsettle it.`,
  ];
};

const settleCommand = Command.make("settle", {
  thread: threadArgument,
  ifIdle: Flag.Boolean("if-idle").pipe(
    Flag.withDescription(
      `If the Thread has work outstanding, change nothing, say why, and exit with code ${ARCHIVE_BUSY_EXIT_CODE} instead of failing. Off by default.`,
    ),
    Flag.withDefault(false),
  ),
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Settle a Thread: mark it done for now, so `regent list` leaves it out. It keeps its name, inbox, Requests, workspace, and any open TUI, and its children stay as they are. A Message that wakes it, your attach, a prompt you type in its TUI, `regent unarchive` once it is archived, or `regent unsettle` puts it back in play. Refused while it is mid-turn, waits for an approval, has undelivered Messages, or has open Requests either way. Settling a settled Thread changes nothing.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(verbsOn(flags.thread, flags.project), ([verbs, thread]) =>
      verbs.settle({ thread, ifIdle: flags.ifIdle }).pipe(
        asCommand,
        Effect.flatMap(({ thread: target, settled: result }) =>
          Effect.gen(function* () {
            if (flags.json) yield* printJson(result);
            else for (const line of formatSettle(result, target)) yield* Console.log(line);
            if (result.outcome === "busy") {
              return yield* new ExitCode({ code: ARCHIVE_BUSY_EXIT_CODE });
            }
          }),
        ),
      ),
    ),
  ),
);

const unsettleCommand = Command.make("unsettle", {
  thread: threadArgument,
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Put a settled Thread back in play, so `regent list` shows it again. Unsettling a Thread that isn't settled changes nothing.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(verbsOn(flags.thread, flags.project), ([verbs, thread]) =>
      verbs.unsettle({ thread }).pipe(
        asCommand,
        Effect.flatMap(({ thread: target, unsettled: result }) => {
          if (flags.json) return printJson(result);
          const named = `${qualifiedName(target)} (${target.id})`;
          return Console.log(
            result.outcome === "unsettled"
              ? `Unsettled ${named}.`
              : `${named} is not settled. Nothing changed.`,
          );
        }),
      ),
    ),
  ),
);

const unarchiveCommand = Command.make("unarchive", {
  thread: threadArgument,
  parent: Flag.String("parent").pipe(
    Flag.withDescription(
      "Bring it back under this live Thread of its project (name, project:name, :name, or id) instead of its old parent.",
    ),
    Flag.optional,
  ),
  noParent: Flag.Boolean("no-parent").pipe(
    Flag.withDescription(
      "Bring it back with no parent, so its old one can stay archived. Off by default: it keeps its old parent.",
    ),
    Flag.withDefault(false),
  ),
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Bring an archived Thread back, named by its id, under its old name and parent, which must be live, or under --parent's Thread, or with --no-parent under none. Its next Message or attach resumes its harness session. An isolated workspace its archive removed is made again first, on its branch at its old path, and the project's restore command, if it has one, runs there: the wt preset's runs Worktrunk's creation hooks. What the archive ended stays ended: its Requests, its inbox, and its process. A Thread that was settled comes back in play. Unarchiving a live Thread changes nothing; `regent set` moves one.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(
      Effect.all([verbsOn(flags.thread, flags.project), parentAsked(flags)]),
      ([[verbs, thread], parent]) =>
        verbs.unarchive({ thread, parent }).pipe(
          asCommand,
          Effect.catchTags({
            ParentUnresolved: (failure) => Effect.fail(parentUnresolved(failure)),
          }),
          Effect.flatMap(({ thread: target, unarchived: result, workspaceRestored }) => {
            if (flags.json) return printJson(result);
            const named = `${qualifiedName(target)} (${target.id})`;
            if (result.outcome === "not-archived") {
              return Console.log(`${named} is not archived. Nothing changed.`);
            }
            return Console.log(
              [
                `Unarchived ${named}.`,
                ...(workspaceRestored
                  ? [`Made its workspace again at ${result.thread.workspace.path}.`]
                  : []),
                ...(result.moved === undefined
                  ? []
                  : [
                      `Its parent was ${result.moved.from?.thread ?? "none"}; it ${result.moved.to === null ? "has none now" : `is ${result.moved.to.thread} now`}.`,
                    ]),
              ].join(" "),
            );
          }),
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
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Stop a Thread and every Thread below it, each child first: interrupt its turn, cancel the Request it serves and those waiting for it, and cancel its waits. Stopped Threads stay live and idle; their inboxes wait until you next message them.",
  ),
  Command.withHandler((flags) =>
    // From an agent's shell, as that agent: it may stop any Thread but itself (ADR-0020).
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

const SETTING_LABEL: Readonly<Record<SetResult["changed"][number]["setting"], string>> = {
  model: "model",
  effort: "effort",
  permissionMode: "permission mode",
};

/** The harness a Thread is changing to, and what it waits for. */
const swapLine = (
  thread: Pick<ThreadView, "harness">,
  swap: NonNullable<ThreadView["swap"]>,
): string =>
  `changing harness from ${thread.harness} to ${swap.harness} (${swap.model ?? "its default model"}${swap.effort === null ? "" : `, effort ${swap.effort}`})${swap.brief ? ", once its agent has written the brief" : ""}`;

const setCommand = Command.make("set", {
  thread: threadArgument,
  harness: Flag.String("harness").pipe(
    Flag.withDescription(
      `Change the Thread's harness to this one: ${BUILT_IN_HARNESSES.map(({ name }) => name).join(", ")}. It must be idle and headless. It keeps its name, parent, children, Requests, inbox, and workspace, and starts a new harness session without the earlier conversation. Without --model or --effort it runs at the new harness's defaults. If the new harness cannot start, the Thread goes back to the old one.`,
    ),
    Flag.optional,
  ),
  brief: Flag.Boolean("brief").pipe(
    Flag.withDescription(
      "With --harness: the outgoing agent first runs one turn to write a brief, which opens the incoming agent's first turn. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  model: Flag.String("model").pipe(Flag.withDescription("The new model."), Flag.optional),
  effort: Flag.String("effort").pipe(
    Flag.withDescription(
      `The new effort, in the harness's own words: ${effortLevelsHelp(BUILT_IN_HARNESSES)}.`,
    ),
    Flag.optional,
  ),
  clearEffort: Flag.Boolean("clear-effort").pipe(
    Flag.withDescription(
      "Clear the Thread's effort, so it runs at its harness's own default. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  permissionMode: Flag.Literals("permission-mode", PermissionMode.literals).pipe(
    Flag.withDescription("The new permission mode. pi records it but does not enforce it."),
    Flag.optional,
  ),
  parent: Flag.String("parent").pipe(
    Flag.withDescription(
      "Move the Thread under this live Thread of its project (name, project:name, :name, or id), which may not be below it.",
    ),
    Flag.optional,
  ),
  noParent: Flag.Boolean("no-parent").pipe(
    Flag.withDescription("Move the Thread out from under its parent, to none. Off by default."),
    Flag.withDefault(false),
  ),
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Change a Thread's harness, model, effort, permission mode, or parent. For the model, effort, and permission mode, a running headless process takes what its harness can change live (Claude and OpenCode all three, pi and Codex a new effort), and restarts when idle for the rest. Every later launch uses them. A Thread that moves to a new parent, or to none, takes the Threads below it along and keeps its session, open TUI, inbox, project, and workspace, and a Reply it owes still goes where it was promised. Stopping or archiving the old parent no longer reaches it. An agent's move is limited by the new parent's max_child_depth and max_live_children; yours is not.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      refuseEffortConflict(Option.isSome(flags.effort) && flags.clearEffort).pipe(
        Effect.andThen(refuseInHookShell("change a Thread's settings")),
      ),
      Effect.flatMap(
        Effect.all([verbsOn(flags.thread, flags.project), parentAsked(flags)]),
        ([[verbs, thread], parent]) =>
          asCommand(
            verbs.set({
              thread,
              parent,
              ...Option.match(flags.harness, {
                onNone: () => ({}),
                onSome: (harness) => ({ harness }),
              }),
              ...(flags.brief ? { brief: true } : {}),
              ...Option.match(flags.model, {
                onNone: () => ({}),
                onSome: (model) => ({ model }),
              }),
              ...Option.match(flags.effort, {
                onNone: () => (flags.clearEffort ? { effort: null } : {}),
                onSome: (effort) => ({ effort }),
              }),
              ...Option.match(flags.permissionMode, {
                onNone: () => ({}),
                onSome: (permissionMode) => ({ permissionMode }),
              }),
            }),
          ).pipe(
            Effect.catchTags({
              ParentUnresolved: (failure) => Effect.fail(parentUnresolved(failure)),
            }),
            Effect.flatMap(({ set: result }) =>
              Effect.gen(function* () {
                if (flags.json) return yield* printJson(result);
                const name = qualifiedName(result.thread);
                const lines = result.changed.map((change) => {
                  const label = change.setting === "effort" ? effortLabel : modelLabel;
                  return `${name}: ${SETTING_LABEL[change.setting]} ${label(change.from, result.thread.harness)} -> ${label(change.to, result.thread.harness)}.`;
                });
                const { swap } = result.thread;
                if (swap !== undefined) lines.push(`${name}: ${swapLine(result.thread, swap)}.`);
                if (result.moved !== undefined) {
                  lines.push(`${name}: parent ${moveLabel(result.moved)}.`);
                }
                yield* Console.log(
                  lines.length === 0 ? `${name} already has those settings.` : lines.join("\n"),
                );
                if (result.note !== undefined) yield* Console.log(result.note);
              }),
            ),
          ),
      ),
    ),
  ),
);

const describeAttach = (result: AttachResult): string => {
  switch (result.outcome) {
    case "focused":
      return `${result.thread} is already attached, in Rex ${result.block}; focused its TUI.`;
    case "attached":
      return result.block === undefined
        ? `${result.thread} is already attached, in a Rex block Regent does not know, so it cannot focus it.`
        : `${result.thread} is already attached, in Rex ${result.block}; left the focus where it is.`;
    case "pending":
      return `${result.thread} is already being attached; its TUI opens ${whereTuiOpens(result)} shortly.`;
    case "attaching":
      return result.midTurn
        ? `Attaching ${result.thread}: its pane opens ${whereTuiOpens(result)} now, and its TUI starts there once the headless turn stops at the next tool boundary. Ctrl-C in the pane stops it now; closing the pane leaves it headless.`
        : `Attaching ${result.thread}: its TUI opens ${whereTuiOpens(result)}.`;
  }
};

const describeLayout = (layout: ChosenLayout): string => {
  switch (layout.kind) {
    case "default":
      return "Layout: Regent's built-in default, a new Rex tab beside the origin's.";
    case "thread":
      return `Layout: ${layout.argv.join(" ")}, the Thread's own${layout.role === null ? "" : `, from role ${layout.role}`}.`;
    case "project":
      return `Layout: ${layout.argv.join(" ")}, from ${layout.file}.`;
    case "named": {
      const what =
        layout.argv !== undefined
          ? `${layout.argv.join(" ")}, from config.toml's [layouts]`
          : layout.name === "float"
            ? "Regent's built-in floating layer over the origin's window"
            : "Regent's built-in default, a new Rex tab beside the origin's";
      const where =
        layout.from === "attach"
          ? "named by --layout"
          : `named by the Thread's own layout${layout.role === undefined || layout.role === null ? "" : `, from role ${layout.role}`}`;
      return `Layout: ${layout.name} (${what}), ${where}.`;
    }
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
            ? `${thread} is already being attached, so an attach now would run no layout. Once it is headless, its layout would get the request below.`
            : `${thread} is already attached${where}, so an attach now would ${instead.outcome === "focused" ? "focus its TUI" : "leave it as it is"} and run no layout. Once it is headless, its layout would get the request below.`,
        ];
  return [
    ...note,
    describeLayout(dryRun.layout),
    "Layout request, on the layout's stdin:",
    JSON.stringify(dryRun.request, null, 2),
  ].join("\n");
};

const attachCommand = Command.make("attach", {
  thread: threadArgument,
  here: hereFlag,
  layout: layoutFlag,
  dryRun: dryRunFlag,
  rexBlock: rexBlockFlag,
  focus: Flag.Boolean("focus").pipe(
    Flag.withDescription(
      "Whether the layout takes focus, and whether an already attached Thread's TUI is focused. --no-focus leaves the focus where it is. Defaults to --focus in your shell and --no-focus in an agent's or a hook's.",
    ),
    Flag.optional,
  ),
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Open the Thread's native TUI through its layout, or with --here in this terminal. It returns once the layout has opened the TUI's pane, and exits non-zero with why when the layout fails; from a hook, it returns at once, and a failure raises an attention item. A Thread whose isolated workspace is still being made opens once its workspace is made, and its attach ends if the workspace cannot be made. Once its TUI opens, your attach marks read the Messages the Thread sent you; an agent's or a hook's marks nothing. Closing the TUI detaches it back to headless. A Codex or OpenCode TUI joins the Thread's running headless process instead of stopping it. Run from an attached agent's shell, the agent's own block is the origin.",
  ),
  Command.withHandler((flags) =>
    checkDryRun(flags.here, flags.dryRun).pipe(
      Effect.andThen(shellVerbs),
      Effect.flatMap((verbs) =>
        Effect.gen(function* () {
          const thread = yield* threadRef(flags.thread, flags.project);
          const origin = yield* originOf(flags.rexBlock);
          const focus = Option.getOrUndefined(flags.focus);
          const layout = Option.getOrUndefined(flags.layout);
          if (flags.dryRun) {
            const { dryRun } = yield* asCommand(
              verbs.attachDryRun({ thread, origin, focus, layout }),
            );
            return yield* flags.json ? printJson(dryRun) : Console.log(describeDryRun(dryRun));
          }
          if (flags.here) {
            const { thread: target, attached } = yield* asCommand(
              verbs.attach({ thread, origin, here: true, layout }),
            );
            return yield* withDaemon((daemon) => runHere(daemon, target.id, attached, flags.json));
          }
          const { thread: target, attached } = yield* asCommand(
            verbs.attach({ thread, origin, focus, layout }),
          );
          yield* refuseClosedBlock(attached);
          yield* awaitLayout(target.id, attached);
          if (flags.json) return yield* printJson(attached);
          yield* Console.log(describeAttach(attached));
        }),
      ),
    ),
  ),
);

/**
 * `detach`'s exit code when the TUI was kept because it is the user's (#177): not 1, so a hook can
 * tell it from a failure, as `archive --if-idle` does.
 */
const DETACH_KEPT_EXIT_CODE = 2;

const describeDetach = (result: DetachRequestResult): string => {
  switch (result.outcome) {
    case "headless":
      return `${result.thread} is not attached; nothing to close.`;
    case "closing":
      return `Closing ${result.thread}'s TUI; the Thread detaches when it exits, and a turn it cut off continues headless.`;
    case "kept":
      return `Left ${result.thread}'s TUI open: ${result.reason ?? "it is the human's"}`;
  }
};

const detachCommand = Command.make("detach", {
  thread: threadArgument,
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      `From a hook or an agent's shell: close the TUI even when the human opened it or typed in it. Without it, a hook's or an agent's detach of such a TUI leaves it open and exits with code ${DETACH_KEPT_EXIT_CODE}. Off by default.`,
    ),
    Flag.withDefault(false),
  ),
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Close the Thread's TUI, which detaches it back to headless as closing the TUI would: a turn it cut off continues headless. A headless Thread is left as it is, so the command is safe to repeat.",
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
      "Hold the Message in the Thread's inbox this long, then send it, such as 30m, 2h or 1h30m. From an agent's shell, it may go to the agent's own Thread, to wake it later. Stopping the Thread holds it with the rest of its inbox; archiving the Thread fails it.",
    ),
    Flag.filterMap(
      (text) => Option.fromUndefinedOr(parseAfter(text)),
      (text) => `--after takes a duration such as 30s, 10m, 2h or 1h30m, not ${text}.`,
    ),
    Flag.optional,
  ),
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Send a Thread a Message from you, which resets its Wake budget. An idle Thread wakes; a busy one gets it as --mode says. Reports the initial outcome; `show` and `peek` show later changes. Run from an agent's shell, it sends as that agent's Thread instead, or as an unidentified agent when the shell cannot show its Thread, and resets nothing.",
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
                ? printJson({ thread: qualifiedName(thread), threadId: thread.id, ...sent })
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

/** Why an inbox waits for its paused account (#421), and until when. */
const accountWait = (paused: AccountPause) =>
  `waits for account ${paused.account}, paused at its usage limit ${
    paused.basis === "fallback"
      ? `until about ${paused.until}`
      : paused.basis === "far"
        ? `with no automatic resume (it resets at ${paused.until})`
        : `until ${paused.until}`
  }`;

const clock = (at: string) => localClock(at);

/** A reset time to the minute, with its date only when it isn't `at`'s day. */
const resetText = (resetsAt: string, at: string): string => {
  const day = localDate(resetsAt);
  return `${day === localDate(at) ? "" : `${day} `}${localClock(resetsAt).slice(0, 5)}`;
};
const count = (ids: ReadonlyArray<string> | undefined) => ids?.length ?? 0;

/** What a settle verdict means for the Messages (#413). */
const SETTLED: Readonly<Record<DeliveryVerdict, string>> = {
  read: "read by the harness",
  unread: "never read, so back in the inbox",
  unknown: "Regent can't tell whether the harness read them, so they go again as a possible repeat",
  lost: "its session is lost, so back in the inbox for a new one",
};

/** One peek event as a line, or undefined to skip it. `party` names senders and origins. */
export const formatPeek = (
  event: PeekEvent,
  party: (id: string | undefined) => string,
): string | undefined => {
  if (event.type === "snapshot") {
    return `Peeking at ${event.thread}: ${event.turnState}${event.pid === null ? ", no process" : `, pid ${event.pid}`}, ${event.inbox.length} in inbox${event.paused === undefined ? "" : `, which ${accountWait(event.paused)}`}. Ctrl-C stops.`;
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
      return `${time} sent ${count(event.messageIds)} Message(s) to the harness${event.possibleRepeat === true ? ", marked as a possible repeat" : ""}`;
    case "settled":
      return `${time} ${count(event.messageIds)} Message(s) the gone process was sent: ${event.verdict === undefined ? "settled" : SETTLED[event.verdict]}`;
    case "accepted":
      return `${time} prompt accepted by the harness`;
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
      return `${time} headless process started, pid ${event.pid}`;
    case "process-exited":
      return `${time} headless process exited: ${event.detail}`;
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
      return `${time} Wake budget reset${event.by === undefined ? "" : ` by ${party(event.by)}`}`;
    case "approval-requested":
      return `${time} approval ${event.approvalId} requested for ${event.tool}`;
    case "approval-answered":
      return `${time} approval ${event.approvalId} ${event.decision === "allow" ? "approved" : "denied"}${event.by === undefined ? "" : ` by ${party(event.by)}`}`;
    case "approval-expired":
      return `${time} approval ${event.approvalId} expired: ${event.reason}`;
    case "subagent-started":
    case "subagent-ended":
      return undefined;
  }
};

const peekCommand = Command.make("peek", {
  thread: threadArgument,
  project: goneProjectFlag,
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
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a Thread's Wake budget: how many unsolicited Messages may still wake it before you next speak to it, and how many it holds. --reset resets it.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      flags.reset ? refuseInHookShell("reset a Wake budget") : Effect.void,
      withDaemon((daemon) =>
        Effect.gen(function* () {
          const target = yield* resolveThread(daemon, flags.thread, flags.project);
          const name = qualifiedName(target);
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
          const verbs = yield* shellVerbs;
          const { result: reset } = yield* verbs
            .command(WakeBudgetReset, {}, { to: { threadId: target.id } })
            .pipe(Effect.scoped);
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

/** How a field reads in `regent roles` when the role leaves it out. */
const UNSET: Readonly<Record<string, string>> = {
  harness: "the creator's, unless in another project or under another parent; else the project's",
  model:
    "the creator's, unless in another project or under another parent; else the project's; else the harness's own",
  permission_mode:
    "the creator's, unless in another project or under another parent; else the project's",
  isolation: "shared",
  layout: "the project's",
};

const showValue = (value: unknown) =>
  typeof value === "string"
    ? value.includes("\n")
      ? `${JSON.stringify(value.split("\n")[0])}…`
      : value
    : JSON.stringify(value);

const rolesCommand = Command.make("roles", { project: projectFlag, json: jsonFlag }).pipe(
  Command.withDescription(
    "List the roles a project's Threads can start from, and where each field came from: a global role file, the project file, or built in. A role's hooks are listed by event; `regent hooks` shows their commands and sources. A bad role is listed as disabled, with the file, key, and problem.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const list = yield* daemon.query(RoleList, yield* scopeOf(flags.project));
        if (flags.json) return yield* printJson(list);
        const lines: Array<string> = [
          list.project === null
            ? "Global roles (run inside a project's directory, or pass --project, to see its roles):"
            : list.projectProblem === undefined
              ? `Roles ${scopePhrase(list.project)}:`
              : `Project ${list.project} is disabled by an invalid config file, so only global roles are listed. ${list.projectProblem}`,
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
          if (role.hookEvents !== undefined) {
            rows.push(["  hooks", role.hookEvents.join(", "), "see regent hooks"]);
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

/** `regent create --targets` could not be read, or is not a list of targets. */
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

const createCommand = Command.make("create", {
  tasks: Argument.String("task").pipe(
    Argument.withDescription(
      "The task, sent as a Request: the Thread starts with only this. Several tasks make several Threads, one per task, sharing the flags, as one batch. A single task of - is read from stdin. With none, the Thread is created idle.",
    ),
    Argument.variadic(),
  ),
  project: projectFlag,
  targets: Flag.String("targets").pipe(
    Flag.withDescription(
      'A JSON file (or - for stdin) listing targets in regent_create\'s shape: [{"task", "summary", "role", "name", "branch", "isolation", "attach", "overrides", "reply", "parent"}]. The flags, --parent, and a single task are every target\'s defaults, --summary only where a target takes that task; a target\'s parent is a Thread or null for none.',
    ),
    Flag.optional,
  ),
  summary: Flag.String("summary").pipe(
    Flag.withDescription(
      "What the task asks, in one short line: `regent tui` shows it in place of the task's first line. It is cut at 120 characters. With several tasks, give each its own in --targets.",
    ),
    Flag.optional,
  ),
  wake: Flag.Literals("wake", WakePolicy.literals).pipe(
    Flag.withDescription(
      "How a batch's Replies reach each recipient: all, together once every Thread has ended its Request, or each, one at a time as they come. Defaults to all.",
    ),
    Flag.optional,
  ),
  role: Flag.String("role").pipe(
    Flag.withDescription(
      "The role to start from (`regent roles` lists them). Defaults to the project's default_role, else general. The flags below override its fields.",
    ),
    Flag.optional,
  ),
  parent: Flag.String("parent").pipe(
    Flag.withDescription(
      "A Thread to be the new Thread's parent, in any project or none (name, project:name, :name, or id): it is created in the parent's project, or outside any project in its directory. Without it, the creator is the parent: from an agent's shell the agent, unless the role sets parent = \"none\", and from yours no Thread.",
    ),
    Flag.optional,
  ),
  noParent: Flag.Boolean("no-parent").pipe(
    Flag.withDescription(
      "No parent, even from an agent's shell, where the Thread is created in the agent's project unless --project names one. Off by default: the role's parent says, else the creator is the parent.",
    ),
    Flag.withDefault(false),
  ),
  reply: Flag.String("reply").pipe(
    Flag.withDescription(
      "Who receives the Reply to the task, comma-separated: any of parent, creator, and human (the human's inbox), or '' for nobody, which leaves it on the Thread. Defaults to the role's reply, else parent, which is the human's inbox when the Thread has no parent.",
    ),
    Flag.optional,
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription(
      "The Thread's name, with one target only. Defaults to the role name plus a counter.",
    ),
    Flag.optional,
  ),
  isolation: Flag.Literals("isolation", Isolation.literals).pipe(
    Flag.withDescription(
      "shared: the parent's workspace (the project's directory without a parent). isolated: its own, from the project's workspace provider (git-worktree unless configured); outside any project, refused. Defaults to the role's.",
    ),
    Flag.optional,
  ),
  branch: branchFlag("With one target, the Thread's"),
  harness: Flag.Literals("harness", BUILT_IN_HARNESS_NAMES).pipe(
    Flag.withDescription(
      `Harness. Defaults to the role's, else the creator's when it is the parent, else the project's, else ${BUILT_IN_HARNESS_NAMES[0]}.`,
    ),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription(
      "Model. Defaults to the role's, else the creator's when it is the parent, else the project's defaults.model, else the harness's own.",
    ),
    Flag.optional,
  ),
  effort: Flag.String("effort").pipe(
    Flag.withDescription(
      `Effort, in the harness's own words: ${effortLevelsHelp(BUILT_IN_HARNESSES)}. Defaults to the role's, else the creator's when it is the parent on the same harness, else the project's defaults.effort, else the harness's own.`,
    ),
    Flag.optional,
  ),
  permissionMode: Flag.Literals("permission-mode", PermissionMode.literals).pipe(
    Flag.withDescription(
      "Permission mode. Defaults to the role's, else the creator's when it is the parent, else the project's, else auto.",
    ),
    Flag.optional,
  ),
  attach: Flag.Boolean("attach").pipe(
    Flag.withDescription(
      "Open the new Thread's TUI through its layout. A Claude or pi Thread is born in that TUI, and gets its task there. A Codex or OpenCode Thread starts headless, and its TUI joins it. From an attached agent's shell, the TUI opens beside the agent's own. Defaults to the role's attach, else off.",
    ),
    Flag.withDefault(false),
  ),
  noAttach: Flag.Boolean("no-attach").pipe(
    Flag.withDescription(
      "Leave the Thread headless, even when its role sets attach = true. Off by default: the role's attach applies.",
    ),
    Flag.withDefault(false),
  ),
  here: hereFlag,
  layout: layoutFlag,
  rexBlock: rexBlockFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Create a Thread from a role, in a project, or, outside every project's directories, with no project in this directory. With a task, it runs its first turn on it as a Request, whose Reply, once it has nothing outstanding, goes to --reply's recipients: by default its parent, or your inbox when it has none. Without one, it is created idle. Several tasks, or --targets, create several at once as one batch. With --attach, or a role that sets attach and no --no-attach, its TUI opens: through its layout, --layout's, or with --here in this terminal. The flags override the role's fields, whoever creates. Your own creates are not limited by max_child_depth or max_live_children. From an agent's shell, the agent creates as itself: the Thread is its child, limited as one, unless --parent, --no-parent, or the role's parent says otherwise.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.attach && flags.noAttach) {
        return yield* new InvalidTargets({
          reason: "--attach opens the TUI and --no-attach leaves it closed. Give one of them.",
        });
      }
      yield* checkTuiFlags(flags.here, flags.noAttach, Option.isSome(flags.layout));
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
        ? parseCreateArgs({ targets: yield* readTargets(flags.targets.value) }, "--targets")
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
      const several = flags.tasks.length > 1 || (listed?.targets?.length ?? 0) > 1;
      if (flags.here && several) {
        return yield* new InvalidTargets({
          reason: "--here runs one TUI in this terminal, so it takes one Thread, not a batch.",
        });
      }
      // Checked before the Thread exists, as the attach after it would refuse the name.
      if (Option.isSome(flags.layout)) {
        const names = layoutNamesIn(defaultConfigDir((yield* CliHost).env));
        if (!names.includes(flags.layout.value)) {
          return yield* new UnknownLayout({ layout: flags.layout.value, names });
        }
      }
      const task =
        flags.tasks.length === 1 ? yield* textOrStdin(flags.tasks[0]!, "The task") : undefined;
      const targets =
        listed?.targets ??
        (flags.tasks.length > 1 ? flags.tasks.map((task) => ({ task })) : undefined);
      const parent = yield* parentAsked(
        flags,
        "To send the Reply to the human, give --reply human. ",
      );
      const reply = Option.isSome(flags.reply) ? parseReply(flags.reply.value) : undefined;
      if (reply !== undefined && "problem" in reply) {
        return yield* new InvalidTargets({ reason: reply.problem });
      }
      const origin = yield* originOf(flags.rexBlock);
      const verbs = yield* shellVerbs;
      // From an agent's shell, the agent creates as itself: under itself, or under the Thread
      // --parent names in any project, within that parent's limits (#226). Its connection closes
      // before `--here` runs the TUI on one of its own.
      const created = yield* verbs
        .create({
          where: yield* scopeOf(flags.project),
          parent,
          ...(reply === undefined ? {} : { reply: reply.reply }),
          task,
          summary: Option.getOrUndefined(flags.summary),
          targets,
          wake: Option.getOrUndefined(flags.wake),
          role: Option.getOrUndefined(flags.role),
          name: Option.getOrUndefined(flags.name),
          branch: Option.getOrUndefined(flags.branch),
          isolation: Option.getOrUndefined(flags.isolation),
          overrides: {
            harness: Option.getOrUndefined(flags.harness),
            model: Option.getOrUndefined(flags.model),
            effort: Option.getOrUndefined(flags.effort),
            permissionMode: Option.getOrUndefined(flags.permissionMode),
          },
          attach: flags.noAttach ? false : flags.attach ? true : undefined,
          // Asked for whichever sets attach, the flag or the role.
          attachAsk: {
            origin,
            ...(flags.here ? { here: true } : {}),
            layout: Option.getOrUndefined(flags.layout),
          },
        })
        .pipe(
          Effect.scoped,
          Effect.catchTags({
            ParentUnresolved: (failure) => Effect.fail(parentUnresolved(failure)),
            CreateUnfinished: (failure) => Effect.fail(failure.error),
          }),
        );
      const attachedChildren = ("children" in created ? created.children : [created]).flatMap(
        (child) =>
          "failed" in child || child.attached === undefined
            ? []
            : [{ threadId: child.thread.id, attached: child.attached }],
      );
      if (flags.json) yield* printJson(created);
      else yield* Console.log(formatCreate(created, (yield* partyHere)("human")));
      for (const { threadId, attached } of attachedChildren) {
        if (flags.here) {
          return yield* withDaemon((daemon) => runHere(daemon, threadId, attached, flags.json));
        }
        // The Thread exists whatever its layout does, so it is printed first.
        yield* awaitLayout(threadId, attached);
        if (!flags.json) yield* Console.log(describeAttach(attached));
      }
    }),
  ),
);

/** `--reply`'s value as its words, or why it is not one. `''` is nobody (#771). */
const parseReply = (
  value: string,
): { readonly reply: ReadonlyArray<string> } | { readonly problem: string } => {
  const words = value
    .split(",")
    .map((word) => word.trim())
    .filter((word) => word !== "");
  const unknown = words.filter(
    (word) => !(ReplyTo.literals as ReadonlyArray<string>).includes(word),
  );
  return unknown.length > 0
    ? {
        problem: `--reply takes parent, creator, and human, comma-separated, or '' for nobody, not ${unknown.join(", ")}.`,
      }
    : { reply: words };
};

/** `regent create`'s text. A batch's failed target says why (#149). */
export const formatCreate = (
  result: FinishedCreate,
  /** How this shell names the human: `you` in the user's, `the human` in an agent's. */
  human: string,
): string => {
  const describe = (child: CreatedChild) => {
    const thread = child.thread;
    return [
      `Created Thread ${qualifiedName(thread)} (${thread.id})${child.requestId === undefined ? "" : ` with Request ${child.requestId}`}, from role ${thread.role}: ${thread.harness}, model ${modelLabel(thread.model, thread.harness)}${effortPart(thread.effort)}, permission mode ${thread.permissionMode}${thread.steppedDownFrom === undefined ? "" : ` (stepped down from the role's ${thread.steppedDownFrom}, which is broader than yours)`}.`,
      ...(thread.project === NO_PROJECT && child.workspace.isolation === "shared"
        ? child.workspace.note === undefined
          ? []
          : [child.workspace.note]
        : [
            workspaceLine(
              child.workspace.path,
              child.workspace.isolation,
              child.workspace.branch,
              child.workspace.note === undefined ? "" : ` ${child.workspace.note}`,
            ),
          ]),
    ];
  };
  // Who receives each Reply (#771): a batch's targets may set their own.
  const started = ("children" in result ? result.children : [result]).filter(
    (child): child is CreatedChild => !("failed" in child),
  );
  const first = started[0];
  const recipientsOf = (child: CreatedChild | undefined) => child?.replyTo ?? ["human"];
  const mixed = started.some((child) => recipientsOf(child).join() !== recipientsOf(first).join());
  const inbox = human === "you" ? "your inbox" : "the human's inbox";
  const routing = (recipients: ReadonlyArray<string>) => {
    const where = recipients
      .map((id) => (id === "human" ? `${inbox} (\`regent inbox\`)` : id))
      .join(" and ");
    const onlyYou = human === "you" && recipients.length === 1 && recipients[0] === "human";
    return recipients.length === 0
      ? { one: "goes to", many: "go to", where: "nobody: it stays on the Thread (`regent show`)" }
      : onlyYou
        ? { one: "comes to", many: "come to", where }
        : { one: "goes to", many: "go to", where };
  };
  const goes = routing(recipientsOf(first));
  const lists = "`regent requests` lists open Requests.";
  if (!("children" in result)) {
    return [
      ...describe(result),
      ...noProjectLine(result.thread),
      result.requestId === undefined
        ? "It is idle, with no task: it runs a turn on the first Message anyone sends it."
        : `Its Reply ${goes.one} ${goes.where}. ${lists}`,
    ].join("\n");
  }
  return [
    `Batch ${result.batchId} (wake ${result.wake}):`,
    ...result.children.flatMap((child) => {
      if ("failed" in child) return [`Failed: ${child.failed}`];
      const own = routing(recipientsOf(child));
      return [...describe(child), ...(mixed ? [`Its Reply ${own.one} ${own.where}.`] : [])];
    }),
    // A batch's children share one parent, and so one project or none.
    ...(first === undefined ? [] : noProjectLine(first.thread, "They belong")),
    mixed
      ? result.wake === "all"
        ? `Each recipient gets its Replies together, once every Request has ended. ${lists}`
        : `Each Reply goes to its recipients as it comes. ${lists}`
      : result.wake === "all"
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
    // An ended Request's age stops at its end, so it says how long it ran.
    `${request.state === "open" ? "" : "ran "}${requestAge(request.ageSeconds)}`,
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
      "A batch id: show that batch, its wake policy, and every Request in it. A Request id shows that Request.",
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
    "List open Requests across the fleet: who asked whom, how long ago, the task's first line, and the batch each was sent in.",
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

const summarizeCommand = Command.make("summarize", {
  request: Argument.String("request").pipe(
    Argument.withDescription("The Request's id, as `regent requests` shows it."),
  ),
  summary: Argument.String("summary").pipe(
    Argument.withDescription("The summary, or - to read it from stdin."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Set a Request's summary: what it asks, in one line, which `regent tui` shows in place of the task's first line. Line breaks become spaces, and it is cut at 120 characters. It is written once: a Request that has one keeps it, and the command prints that one and exits 0. The Thread never reads it.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const summary = yield* textOrStdin(flags.summary, "The summary");
      const verbs = yield* shellVerbs;
      const { result } = yield* verbs.command(RequestSummarize, {
        requestId: flags.request,
        summary,
      });
      if (flags.json) return yield* printJson(result);
      yield* Console.log(
        result.status === "set"
          ? `Summarized ${result.requestId}: ${result.summary}`
          : `${result.requestId} already has a summary, so it is unchanged: ${result.summary}`,
      );
    }).pipe(Effect.scoped),
  ),
);

const answerCommand = Command.make("answer", {
  question: Argument.String("question").pipe(
    Argument.withDescription("The question's id, as `regent requests` or `regent inbox` shows it."),
  ),
  answer: Argument.String("answer").pipe(
    Argument.withDescription("The answer, sent to the child, or - to read it from stdin."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Answer a question a Thread asked with regent_ask. The first answer wins, whoever gives it; a later one is refused. The answer wakes the Thread that asked.",
  ),
  Command.withHandler((flags) =>
    // From an agent's shell, it answers as that agent, any but the one that asked (ADR-0020).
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
                  `Answered ${result.questionId}: ${result.child} gets your answer and wakes for it.`,
                ),
          ),
        ),
    ),
  ),
);

const workspaceRmCommand = Command.make("rm", {
  thread: threadArgument,
  project: goneProjectFlag,
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Remove it even with uncommitted files, which are lost. Its branch is kept, merged or not. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Remove an archived Thread's isolated workspace that archiving kept, and resolve its attention item. Without --force, a workspace with uncommitted files stays, and its branch is deleted in each repo where it is merged.",
  ),
  Command.withHandler((flags) =>
    Effect.andThen(
      refuseInHookShell("remove a workspace"),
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
              reason: `${found.thread}'s workspace was kept. ${status.reason ?? ""}${flags.force ? "" : "\nPass --force to discard it."}`,
            });
          }
          if (!flags.json) {
            yield* Console.log(`Removed ${found.thread}'s workspace ${status.path}.`);
          }
        }),
      ),
    ),
  ),
);

const workspaceCommand = Command.make("workspace").pipe(
  Command.withDescription("Manage isolated workspaces."),
  Command.withSubcommands([workspaceRmCommand]),
);

export const threadCommands = [
  createCommand,
  listCommand,
  showCommand,
  renameCommand,
  archiveCommand,
  unarchiveCommand,
  settleCommand,
  unsettleCommand,
  stopCommand,
  attachCommand,
  detachCommand,
  setCommand,
  sendCommand,
  peekCommand,
  budgetCommand,
  rolesCommand,
  requestsCommand,
  summarizeCommand,
  workspaceCommand,
  answerCommand,
] as const;
