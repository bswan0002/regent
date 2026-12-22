/** Output helpers every CLI command shares. */
import { Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of human-readable output. Off by default."),
  Flag.withDefault(false),
);

/**
 * A command that has printed its outcome, and exits with `code` instead of 0, such as
 * `archive --if-idle` leaving a busy Thread live. The runner prints nothing more for it.
 */
export class ExitCode extends Schema.TaggedError<ExitCode>()("ExitCode", { code: Schema.Number }) {}

export const jsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const printJson = (value: unknown) => Console.log(jsonLine(value));

const pad = (n: number) => String(n).padStart(2, "0");

/** The local date and time parts of a stored time (ISO 8601, UTC), if it is one. */
const localParts = (iso: string, zone?: string) =>
  DateTime.makeZoned(iso, { timeZone: zone || DateTime.zoneMakeLocal() }).pipe(
    Option.map(DateTime.toParts),
  );

/**
 * A stored time (ISO 8601, UTC) as a person reads it: the local date and time to the second,
 * `2026-12-01 14:32:10`. `--json` keeps the ISO string. Text that isn't a time comes back as is.
 */
export const localTime = (iso: string, zone?: string): string =>
  Option.match(localParts(iso, zone), {
    onNone: () => iso,
    onSome: (p) =>
      `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`,
  });

/** The local date of a stored time, `2026-12-01`. */
export const localDate = (iso: string, zone?: string): string => localTime(iso, zone).slice(0, 10);

/** The local time of day of a stored time, `14:32:10`. */
export const localClock = (iso: string, zone?: string): string =>
  localTime(iso, zone).slice(11, 19);

/**
 * Whether the command line asks for `--json`. Read from argv, because a failure can come before
 * `effect/cli` has parsed the flags, or from a parse error. Stops at `--`, after which
 * arguments are text.
 */
export const jsonRequested = (args: ReadonlyArray<string>): boolean => {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).some(
    (arg) => arg === "--json" || arg === "--json=true",
  );
};

/**
 * A failure as `--json` prints it: `{ "error": { "tag", "message", "code"? } }`. `tag` is the
 * error's `_tag`, or `Defect` for a bug. `code` is the daemon's protocol error code, when the
 * daemon refused the handshake or the call. t3code's CLI has no JSON error object to follow; it
 * only keeps stdout clean in JSON mode (`apps/server/src/cli/workflow.ts:179`), as this does.
 */
export const errorJson = (error: unknown, defect: boolean): { readonly error: object } => {
  // A parse error reaches here as `ShowHelp` wrapping what went wrong.
  const wrapped = (error as { readonly _tag?: unknown; readonly errors?: unknown }) ?? {};
  if (
    !defect &&
    wrapped._tag === "ShowHelp" &&
    Array.isArray(wrapped.errors) &&
    wrapped.errors.length > 0
  ) {
    const first = errorJson(wrapped.errors[0], false).error as { readonly tag: string };
    const messages = wrapped.errors.map((inner: unknown) =>
      inner instanceof Error ? inner.message : String(inner),
    );
    return { error: { tag: first.tag, message: messages.join("; ") } };
  }
  const fields = (typeof error === "object" && error !== null ? error : {}) as {
    readonly _tag?: unknown;
    readonly message?: unknown;
    readonly error?: { readonly code?: unknown };
  };
  const tag = !defect && typeof fields._tag === "string" ? fields._tag : "Defect";
  const message = typeof fields.message === "string" ? fields.message : String(error);
  const code = typeof fields.error?.code === "string" ? fields.error.code : undefined;
  return { error: { tag, message, ...(code === undefined ? {} : { code }) } };
};
