/**
 * `regent pr refresh [<thread>]` (#798): refresh pull request badges now, past the cadence and the
 * read cache, as the TUI's `R` does. A noun and its verb, as `regent workspace rm` and `regent
 * project add` are, so later pull request commands have a home; `pr` is the name `gh` gives it.
 */
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PullRequestsRefresh } from "../pullRequests/operations.ts";
import { jsonFlag, printJson } from "./output.ts";
import { resolveThread, withDaemon } from "./threads.ts";

class NoWorkspace extends Schema.TaggedError<NoWorkspace>()("NoWorkspace", {
  thread: Schema.String,
}) {
  override get message(): string {
    return `${this.thread} has no isolated workspace whose pull requests to refresh.`;
  }
}

const refreshCommand = Command.make("refresh", {
  thread: Argument.String("thread").pipe(
    Argument.withDescription(
      "A Thread whose workspace to refresh: name, project:name, :name for one outside any project, or id. A shared child names its parent's workspace. Omitted: every workspace.",
    ),
    Argument.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Refresh the pull requests of a Thread's isolated workspace now, or of every workspace, past the minute-to-quarter-hour cadence Regent keeps between a Thread's turn ends. It returns once the refresh is queued; `regent tui` shows what it finds. Exits nonzero when the Thread has no isolated workspace.",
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
        if (target !== undefined && result.workspaces.length === 0) {
          return yield* new NoWorkspace({ thread: target.name });
        }
        if (flags.json) return;
        const names = result.workspaces.map((workspace) => workspace.name);
        yield* Console.log(
          names.length === 0
            ? "No isolated workspace to refresh."
            : `Refreshing the pull requests of ${names.length === 1 ? `${names[0]}'s workspace` : `${names.length} workspaces: ${names.join(", ")}`}.`,
        );
      }),
    ),
  ),
);

const prCommand = Command.make("pr").pipe(
  Command.withDescription("Pull requests on isolated workspaces, as the Fleet's badges show them."),
  Command.withSubcommands([refreshCommand]),
);

export const pullRequestCommands = [prCommand] as const;
