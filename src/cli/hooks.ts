/**
 * `regent hooks` and `regent hooks test`: which hooks will run, and what one would read, without
 * running it (ADR-0015). Worktrunk's counterparts are `wt hook show` and `wt hook <type>
 * --dry-run`; regent keeps the names the spec gives them (#156).
 */
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Config from "../config/Config.ts";
import type { ConfiguredHook, HookProblem } from "../hooks/hookConfig.ts";
import { HookList, HookTest } from "../hooks/operations.ts";
import { scopePhrase } from "../threads/vocabulary.ts";
import { jsonFlag, printJson } from "./output.ts";
import {
  goneProjectFlag,
  projectFlag,
  scopeOf,
  table,
  threadArgument,
  threadRef,
  withDaemon,
} from "./threads.ts";

/** An argv as a shell would read it back; a script is its path. */
const commandLine = (argv: ReadonlyArray<string>) =>
  argv.map((arg) => (/^[\w@%+=:,./~-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(" ");

const layerOf = (hook: ConfiguredHook) =>
  hook.layer === "role" ? `role ${hook.role}` : hook.layer === "project" ? "project" : "global";

const sourceOf = (hook: ConfiguredHook) => `${layerOf(hook)}: ${hook.source}, ${hook.key}`;

const problemLines = (problems: ReadonlyArray<HookProblem>) =>
  problems.length === 0
    ? []
    : ["", "Disabled:", ...problems.map((problem) => `  ${Config.formatProblem(problem)}`)];

const listCommand = Command.make("hooks", { project: projectFlag, json: jsonFlag }).pipe(
  Command.withDescription(
    "List the hooks each event runs, global first, then the project's, then each role's, with the file and key that define each. A role's hooks run only for its Threads. An entry with a mistake is listed as disabled, with the file, key, and problem.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const list = yield* daemon.query(HookList, yield* scopeOf(flags.project));
        if (flags.json) return yield* printJson(list);
        const lines = [
          list.project === null
            ? "Global hooks (run inside a project's directory, or pass --project, to see its hooks):"
            : `Hooks ${scopePhrase(list.project)}:`,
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

/** A hook's stdin, laid out to read; the hook gets the same value on one line. */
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
  project: goneProjectFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Print the commands an event would run for a Thread, with the cwd and the JSON each would read on stdin, and run nothing. post-request-start uses the last Request the Thread was sent, post-request-end the last it served to its end, post-pr-change the last change in its pull request, and post-attention its last attention item.",
  ),
  Command.withHandler((flags) =>
    withDaemon((daemon) =>
      Effect.gen(function* () {
        const { ref, where } = yield* threadRef(flags.thread, flags.project);
        const preview = yield* daemon.query(HookTest, { ...where, event: flags.event, ref });
        if (flags.json) return yield* printJson(preview);
        const lines =
          preview.hooks.length === 0
            ? [`No ${preview.event} hooks run for ${ref}.`]
            : [
                `${preview.event} for ${ref} would run ${preview.hooks.length} hook${preview.hooks.length === 1 ? "" : "s"}, in this order. Nothing ran.`,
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
