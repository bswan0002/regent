/**
 * `regent hooks` and `regent hooks test`: which Hooks will run, and what one would read, without
 * running it (ADR-0015). Worktrunk's counterparts are `wt hook show` and `wt hook <type>
 * --dry-run`; regent keeps the names the spec gives them (#156).
 */
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Config from "../config/Config.ts";
import type { ConfiguredHook, HookProblem } from "../hooks/hookConfig.ts";
import { HookList, HookTest } from "../hooks/operations.ts";
import { NO_PROJECT } from "../threads/vocabulary.ts";
import { jsonFlag, printJson } from "./output.ts";
import { projectFlag, scopeOf, table, threadArgument, withDaemon } from "./threads.ts";

/** An argv as a shell would read it back; a script is its path. */
const commandLine = (argv: ReadonlyArray<string>) =>
  argv.map((arg) => (/^[\w@%+=:,./~-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(" ");

const layerOf = (hook: ConfiguredHook) =>
  hook.layer === "role" ? `Role ${hook.role}` : hook.layer === "project" ? "Project" : "global";

const sourceOf = (hook: ConfiguredHook) => `${layerOf(hook)}: ${hook.source}, ${hook.key}`;

const problemLines = (problems: ReadonlyArray<HookProblem>) =>
  problems.length === 0
    ? []
    : ["", "Disabled:", ...problems.map((problem) => `  ${Config.formatProblem(problem)}`)];

const listCommand = Command.make("hooks", { project: projectFlag, json: jsonFlag }).pipe(
  Command.withDescription(
    "List the Hooks each event runs, global first, then the Project's, then each Role's, with the file and key that define each. A Role's Hooks run only for its Threads. An entry with a mistake is listed as disabled, with the file, key, and problem.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const list = yield* daemon.query(HookList, scopeOf(flags.project));
        if (flags.json) return yield* printJson(list);
        const lines = [
          list.project === null
            ? "Global Hooks (run inside a Project's directory, or pass --project, to see its Hooks):"
            : list.project === NO_PROJECT
              ? "Hooks outside any Project, global only:"
              : `Hooks in Project ${list.project}:`,
        ];
        if (list.hooks.length === 0) lines.push("", "(none)");
        for (const event of Config.HookEvent.literals) {
          const hooks = list.hooks.filter((hook) => hook.event === event);
          if (hooks.length === 0) continue;
          lines.push(
            "",
            event,
            table(
              hooks.map((hook) => [`  hook:${hook.name}`, commandLine(hook.argv), sourceOf(hook)]),
            ),
          );
        }
        yield* Console.log([...lines, ...problemLines(list.problems)].join("\n"));
      }),
    ),
  ),
);

/** A Hook's stdin, laid out to read; the Hook gets the same value on one line. */
const stdinBlock = (input: unknown) =>
  JSON.stringify(input, null, 2)
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");

const testCommand = Command.make("test", {
  event: Argument.Literals("event", Config.HookEvent.literals).pipe(
    Argument.withDescription("The event to test."),
  ),
  thread: threadArgument,
  project: projectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Print the commands an event would run for a Thread, with the cwd and the JSON each would read on stdin, and run nothing. post-request-end uses the last Request the Thread served, and post-attention its last Attention item.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const preview = yield* daemon.query(HookTest, {
          ...scopeOf(flags.project),
          event: flags.event,
          ref: flags.thread,
        });
        if (flags.json) return yield* printJson(preview);
        const lines =
          preview.hooks.length === 0
            ? [`No ${preview.event} Hooks run for ${flags.thread}.`]
            : [
                `${preview.event} for ${flags.thread} would run ${preview.hooks.length} Hook${preview.hooks.length === 1 ? "" : "s"}, in this order. Nothing ran.`,
              ];
        for (const hook of preview.hooks) {
          lines.push(
            "",
            `hook:${hook.name}  (${sourceOf(hook)})`,
            `  command  ${commandLine(hook.argv)}`,
            `  cwd      ${hook.cwd}`,
            "  stdin",
            stdinBlock(hook.input),
          );
        }
        yield* Console.log([...lines, ...problemLines(preview.problems)].join("\n"));
      }),
    ),
  ),
);

export const hooksCommand = listCommand.pipe(Command.withSubcommands([testCommand]));
