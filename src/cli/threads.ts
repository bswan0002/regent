/**
 * Thread commands: `new`, `list`, `show`, `rename`, `archive`.
 *
 * Each maps to one engine command or query (#1, "Daemon socket protocol"), with a
 * client-generated command id. The CLI sends its cwd, and the Daemon picks the Project from
 * it, so the CLI never reads config. `--json` prints the Daemon's result, as t3code's thread
 * CLI does (`apps/server/src/cli/thread.ts:905-908,1020-1068`, commit 73c1866).
 *
 * Deviation: t3code's thread CLI calls one tool per command. `rename` and `archive` here first
 * resolve the Thread with a query, because an engine command is addressed by Thread id.
 */
import * as NodeCrypto from "node:crypto";
import { Argument, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { defaultStateDir, statePaths } from "../paths.ts";
import type { DispatchResult } from "../engine/Engine.ts";
import {
  THREAD_ARCHIVE,
  THREAD_CREATE,
  THREAD_LIST,
  THREAD_RENAME,
  THREAD_RESOLVE,
  THREAD_SHOW,
  type ListResult,
  type ThreadDetail,
  type ThreadView,
} from "../threads/ThreadsModule.ts";
import { Harness, PermissionMode } from "../threads/vocabulary.ts";
import { jsonFlag, printJson } from "./output.ts";

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("Project name. Defaults to the Project whose directory holds this one."),
  Flag.optional,
);

const threadArgument = Argument.String("thread").pipe(
  Argument.withDescription("Thread name, project/name, or id."),
);

/** The cwd, and `--project` when given: where a command was run. */
const scopeOf = (project: Option.Option<string>) => ({
  cwd: process.cwd(),
  ...Option.match(project, { onNone: () => ({}), onSome: (name) => ({ project: name }) }),
});

interface DaemonClient {
  readonly query: (name: string, input: unknown) => Effect.Effect<unknown, unknown>;
  /** Dispatches with a fresh command id and returns the command's result. */
  readonly dispatch: (
    type: string,
    payload: unknown,
    threadId?: string,
  ) => Effect.Effect<unknown, unknown>;
}

const withDaemon = <A, E>(use: (daemon: DaemonClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const connection = yield* connectOrStart(statePaths(defaultStateDir()), { client: "cli" });
    return yield* use({
      query: (name, input) => connection.call({ type: "query", name, input }),
      dispatch: (type, payload, threadId) =>
        connection
          .call({
            type: "dispatch",
            command: {
              commandId: NodeCrypto.randomUUID(),
              type,
              ...(threadId === undefined ? {} : { threadId }),
              payload,
            },
          })
          .pipe(Effect.map((reply) => (reply as DispatchResult).result)),
    });
  }).pipe(Effect.scoped);

const qualified = (thread: ThreadView) => `${thread.project}/${thread.name}`;

const table = (rows: ReadonlyArray<ReadonlyArray<string>>) => {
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

const newCommand = Command.make("new", {
  project: projectFlag,
  name: Flag.String("name").pipe(
    Flag.withDescription("Thread name. Defaults to the Harness name plus a counter."),
    Flag.optional,
  ),
  harness: Flag.Literals("harness", Harness.literals).pipe(
    Flag.withDescription("Harness. Defaults to the Project's, else claude."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("Model. Defaults to the Project's defaults.model."),
    Flag.optional,
  ),
  permissionMode: Flag.Literals("permission-mode", PermissionMode.literals).pipe(
    Flag.withDescription("Permission mode. Defaults to the Project's, else manual."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Create a Thread in a Project."),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const optional = (key: string, value: Option.Option<string>) =>
          Option.match(value, { onNone: () => ({}), onSome: (inner) => ({ [key]: inner }) });
        const thread = (yield* daemon.dispatch(THREAD_CREATE, {
          ...scopeOf(flags.project),
          ...optional("name", flags.name),
          ...optional("harness", flags.harness),
          ...optional("model", flags.model),
          ...optional("permissionMode", flags.permissionMode),
        })) as ThreadView;
        yield* flags.json
          ? printJson(thread)
          : Console.log(
              `Created Thread ${qualified(thread)} (${thread.id}): ${thread.harness}, model ${thread.model}, Permission mode ${thread.permissionMode}.`,
            );
      }),
    ),
  ),
);

const listCommand = Command.make("list", {
  project: projectFlag,
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("List every Project's Threads, even inside a Project's directory."),
    Flag.withDefault(false),
  ),
  archived: Flag.Boolean("archived").pipe(
    Flag.withDescription("Include archived Threads."),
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
        const list = (yield* daemon.query(THREAD_LIST, {
          ...scopeOf(flags.project),
          all: flags.all,
          archived: flags.archived,
        })) as ListResult;
        if (flags.json) return yield* printJson(list);
        for (const problem of list.problems) {
          yield* Effect.sync(() => process.stderr.write(`regent: Project disabled: ${problem}\n`));
        }
        if (list.threads.length === 0) {
          return yield* Console.log(
            list.project === null ? "No Threads." : `No Threads in Project ${list.project}.`,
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
    "Show a Thread's record, Harness session, Lease holder, recent turns, and recent Messages.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const thread = (yield* daemon.query(THREAD_SHOW, {
          ...scopeOf(flags.project),
          ref: flags.thread,
        })) as ThreadDetail;
        if (flags.json) return yield* printJson(thread);
        const none = "(none)";
        yield* Console.log(
          [
            `Thread ${qualified(thread)}${thread.archivedAt === null ? "" : " (archived)"}`,
            `  id               ${thread.id}`,
            `  Project          ${thread.project}`,
            `  Harness          ${thread.harness}`,
            `  model            ${thread.model}`,
            `  Permission mode  ${thread.permissionMode}`,
            `  cwd              ${thread.cwd}`,
            `  Mode             ${thread.mode}`,
            `  turn state       ${thread.turnState}`,
            `  Inbox            ${thread.inboxCount}`,
            `  Wake budget left ${thread.wakeBudgetLeft}`,
            `  created          ${thread.createdAt}`,
            ...(thread.archivedAt === null ? [] : [`  archived         ${thread.archivedAt}`]),
            `  Harness session  ${thread.session.current ?? none}`,
            ...thread.session.superseded.map((session) => `    superseded     ${session}`),
            `  Lease holder     ${thread.lease ?? none}`,
            `  recent turns     ${thread.recentTurns.length === 0 ? none : thread.recentTurns.length}`,
            `  recent Messages  ${thread.recentMessages.length === 0 ? none : thread.recentMessages.length}`,
          ].join("\n"),
        );
      }),
    ),
  ),
);

const resolveThread = (daemon: DaemonClient, ref: string, project: Option.Option<string>) =>
  daemon
    .query(THREAD_RESOLVE, { ...scopeOf(project), ref })
    .pipe(Effect.map((view) => view as ThreadView));

const renameCommand = Command.make("rename", {
  thread: threadArgument,
  name: Argument.String("new-name").pipe(Argument.withDescription("The new Thread name.")),
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Rename a Thread. The old name stops resolving at once; no redirect is kept.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const target = yield* resolveThread(daemon, flags.thread, flags.project);
        const renamed = (yield* daemon.dispatch(
          THREAD_RENAME,
          { name: flags.name },
          target.id,
        )) as ThreadView & { readonly previousName: string };
        yield* flags.json
          ? printJson(renamed)
          : Console.log(
              `Renamed ${renamed.project}/${renamed.previousName} to ${qualified(renamed)} (${renamed.id}).`,
            );
      }),
    ),
  ),
);

const archiveCommand = Command.make("archive", {
  thread: threadArgument,
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Archive a Thread. It is never deleted: `regent show <id>` still reads it, and its name is free.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const target = yield* resolveThread(daemon, flags.thread, flags.project);
        const result = (yield* daemon.dispatch(THREAD_ARCHIVE, {}, target.id)) as {
          readonly archived: ReadonlyArray<ThreadView>;
        };
        if (flags.json) return yield* printJson(result);
        for (const thread of result.archived) {
          yield* Console.log(
            `Archived ${qualified(thread)} (${thread.id}). Read it with \`regent show ${thread.id}\`.`,
          );
        }
      }),
    ),
  ),
);

export const threadCommands = [
  newCommand,
  listCommand,
  showCommand,
  renameCommand,
  archiveCommand,
] as const;
