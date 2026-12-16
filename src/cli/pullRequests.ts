/**
 * `regent pr refresh [<thread>]` (#798): refresh pull request badges now, past the cadence and the
 * read cache, as the TUI's `R` does. `regent pr link <thread> <url>` and `regent pr unlink
 * <thread>` (#948): link a Thread to one pull request by URL, as a reviewer hook does from its
 * task. A noun and its verbs, as `regent workspace rm` and `regent project add` are; `pr` is the
 * name `gh` gives it.
 */
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PullRequestsLink, PullRequestsRefresh } from "../pullRequests/operations.ts";
import { jsonFlag, printJson } from "./output.ts";
import { resolveThread, withDaemon } from "./threads.ts";

class NoWorkspace extends Schema.TaggedError<NoWorkspace>()("NoWorkspace", {
  thread: Schema.String,
}) {
  override get message(): string {
    return `${this.thread} has no isolated workspace or linked pull request to refresh.`;
  }
}

const refreshCommand = Command.make("refresh", {
  thread: Argument.String("thread").pipe(
    Argument.withDescription(
      "A Thread whose pull requests to refresh: name, project:name, :name for one outside any project, or id. A shared child names its parent's workspace, and its own linked pull request. Omitted: every workspace and link.",
    ),
    Argument.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Refresh the pull requests of a Thread's isolated workspace and the one it links to now, or of every workspace and link, without waiting for Regent's next check. It returns once the refresh is queued; `regent tui` shows what it finds. Exits nonzero when the Thread has neither.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const target = Option.isSome(flags.thread)
          ? yield* resolveThread(daemon, flags.thread.value, Option.none())
          : undefined;
        const result = yield* daemon.dispatch(
          PullRequestsRefresh,
          {},
          target === undefined ? {} : { threadId: target.id },
        );
        if (flags.json) yield* printJson(result);
        const links = result.links ?? [];
        if (target !== undefined && result.workspaces.length === 0 && links.length === 0) {
          return yield* new NoWorkspace({ thread: target.name });
        }
        if (flags.json) return;
        const names = result.workspaces.map((workspace) => workspace.name);
        const parts = [
          ...(names.length === 0
            ? []
            : [
                names.length === 1
                  ? `${names[0]}'s workspace`
                  : `${names.length} workspaces: ${names.join(", ")}`,
              ]),
          ...(links.length === 0
            ? []
            : [
                links.length === 1
                  ? `${links[0]!.name}'s linked ${links[0]!.url}`
                  : `${links.length} linked: ${links.map((link) => link.name).join(", ")}`,
              ]),
        ];
        yield* Console.log(
          parts.length === 0
            ? "No isolated workspace or linked pull request to refresh."
            : `Refreshing the pull requests of ${parts.join(", and ")}.`,
        );
      }),
    ),
  ),
);

const threadArgument = (what: string) =>
  Argument.String("thread").pipe(
    Argument.withDescription(
      `The Thread ${what}: name, project:name, :name for one outside any project, or id.`,
    ),
  );

const linkCommand = Command.make("link", {
  thread: threadArgument("to link"),
  url: Argument.String("url").pipe(
    Argument.withDescription(
      "The pull request's URL, such as https://github.com/OWNER/REPO/pull/123. A page under it, such as its files, names it too.",
    ),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Link a Thread to one pull request by its URL. The Fleet shows that pull request's badge on this Thread alone, in place of its workspace's, and Regent keeps it fresh as it does a workspace's. Linking needs no checkout and writes nothing to GitHub. A new link replaces the old.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const target = yield* resolveThread(daemon, flags.thread, Option.none());
        const result = yield* daemon.dispatch(
          PullRequestsLink,
          { url: flags.url },
          { threadId: target.id },
        );
        if (flags.json) return yield* printJson(result);
        const link = result.link!;
        yield* Console.log(
          result.changed
            ? `Linked ${target.name} to ${link.repo} #${link.number}: ${link.url}`
            : `${target.name} is already linked to ${link.repo} #${link.number}.`,
        );
      }),
    ),
  ),
);

const unlinkCommand = Command.make("unlink", {
  thread: threadArgument("to unlink"),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Remove a Thread's pull request link. The Fleet shows its workspace's pull requests again, if it owns one.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const target = yield* resolveThread(daemon, flags.thread, Option.none());
        const result = yield* daemon.dispatch(
          PullRequestsLink,
          { url: null },
          { threadId: target.id },
        );
        if (flags.json) return yield* printJson(result);
        yield* Console.log(
          result.changed
            ? `Unlinked ${target.name}'s pull request.`
            : `${target.name} has no linked pull request.`,
        );
      }),
    ),
  ),
);

const prCommand = Command.make("pr").pipe(
  Command.withDescription(
    "Pull requests on isolated workspaces, or linked to a Thread, as the Fleet's badges show them.",
  ),
  Command.withSubcommands([linkCommand, unlinkCommand, refreshCommand]),
);

export const pullRequestCommands = [prCommand] as const;
