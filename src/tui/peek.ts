/**
 * `v` in `regent tui` (#164): `regent peek <thread>` in a large floating layer over the TUI's own
 * Rex window, or wherever `config.toml`'s `peek_layout` places it, through the Rex executor port
 * (`Layout.ts`). Peek reads only the fleet, so the TUI opens it itself rather than asking the
 * Daemon, and reads `peek_layout` at each Peek, as regent reads config on every use.
 */
import * as Effect from "effect/Effect";
import type { LayoutExecutor, PeekRequest } from "../attach/Layout.ts";
import { formatProblem, load } from "../config/Config.ts";
import { NO_PROJECT } from "../threads/vocabulary.ts";
import type { FleetThread } from "./fleetModel.ts";

export interface PeekFromTuiOptions {
  readonly rex: Pick<LayoutExecutor, "peek">;
  /** The TUI's own Rex block (`REX_BLOCK`), the request's Origin; undefined outside Rex. */
  readonly origin: string | undefined;
  /** How to run this regent: the Node binary and the CLI script. */
  readonly regent: ReadonlyArray<string>;
  /** Where `config.toml` and the Project files are read from. */
  readonly configDir: string;
}

/** The Peek request for the Thread and the `peek_layout` to run, or why Peek cannot open. */
const planPeek = (options: PeekFromTuiOptions, thread: FleetThread) => {
  const config = load(options.configDir);
  if ("problem" in config.settings) return { refused: formatProblem(config.settings) };
  const layout = config.settings.peekLayout;
  if (layout === undefined && options.origin === undefined) {
    return {
      refused: `regent tui is not running in Rex, so it cannot float Peek. Run regent peek ${thread.project}/${thread.name} instead.`,
    };
  }
  const project =
    thread.project === NO_PROJECT
      ? null
      : config.projects.find((each) => each.name === thread.project);
  if (project === undefined) {
    const disabled = config.projectProblems.find((each) => each.project === thread.project);
    return {
      refused:
        disabled === undefined
          ? `Project ${thread.project} has no file in ${options.configDir}/projects.`
          : formatProblem(disabled),
    };
  }
  const request: PeekRequest = {
    version: 1,
    thread: { id: thread.id, name: thread.name },
    project:
      project === null
        ? null
        : { name: project.name, root: project.root, rexSession: project.rexSession },
    cwd: thread.cwd,
    origin: options.origin === undefined ? null : { block: options.origin },
    command: [...options.regent, "peek", thread.id],
  };
  return { request, layout };
};

/** Opens Peek on the Thread, resolving with a status line or rejecting with why it could not. */
export const peekFromTui =
  (options: PeekFromTuiOptions) =>
  (thread: FleetThread): Promise<string> => {
    const planned = planPeek(options, thread);
    if ("refused" in planned) return Promise.reject(new Error(planned.refused));
    return Effect.runPromise(
      options.rex
        .peek(planned.request, planned.layout)
        .pipe(
          Effect.as(`Peek on ${thread.name} opened.`),
          Effect.catchTags({ LayoutFailed: (failed) => Effect.die(new Error(failed.detail)) }),
        ),
    );
  };
