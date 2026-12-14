/**
 * What every harness's skill reader shares (#903). A reader asks the harness itself, so overrides,
 * plugins and disabled skills are as a session in the Thread's workspace has them. It runs a
 * process of its own, as the evidence readers do: the Thread's may be gone, or be a TUI regent
 * cannot ask. It starts no agent turn.
 *
 * As in t3code's `CodexProvider` (`listCodexSkills`, commit 73c1866), each harness gives names and
 * descriptions. t3code finds Claude's by scanning its folders (`discoverClaudeSkills`), which
 * misses what Claude Code's own precedence and plugins decide, so regent asks Claude Code.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { DriverError } from "../headless/Driver.ts";

/** How long a harness may take to start and answer. pi loads the user's packages first. */
const READ_TIMEOUT = Duration.seconds(30);

/** The reader's process ends with the read, and any failure says the list is unavailable. */
export const readingSkills = <A>(
  harness: string,
  read: Effect.Effect<A, { readonly message: string }, Scope.Scope>,
): Effect.Effect<A, DriverError> => {
  const failed = (detail: string) =>
    new DriverError({ operation: `list ${harness}'s skills`, detail });
  return read.pipe(
    Effect.scoped,
    Effect.mapError((error) => failed(error.message)),
    Effect.timeoutOrElse({
      duration: READ_TIMEOUT,
      orElse: () => Effect.fail(failed(`no answer in ${Duration.format(READ_TIMEOUT)}`)),
    }),
  );
};
