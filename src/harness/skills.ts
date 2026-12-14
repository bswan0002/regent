/**
 * A skill reader asks the harness itself (#903), on a process of its own: the Thread's may be gone,
 * or be a TUI. t3code scans Claude's folders instead (`discoverClaudeSkills`, commit 73c1866), which
 * misses what Claude Code's own precedence and plugins decide.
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
