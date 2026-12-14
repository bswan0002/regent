/**
 * What the author of a Message selected, beside the text they wrote (#900). A mention is made only
 * by an explicit selection: text that looks like one, such as a typed `@name`, is text, and
 * nothing here or later derives a mention from it.
 *
 * t3code has no counterpart: its composer sends a skill as its literal `$name` text and leaves the
 * harness to find it there.
 */
import * as Schema from "effect/Schema";

export const Mention = Schema.Struct({
  kind: Schema.Literals(["skill", "file", "directory"]),
  /**
   * What was selected: the skill's name, as its harness reports it, or a path relative to the
   * Thread's workspace. A directory's path ends in a slash.
   */
  target: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),
  /** Where its `@target` stands in the Message's body, in UTF-16 code units; `end` is exclusive. */
  start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  end: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type Mention = typeof Mention.Type;

export const Mentions = Schema.Array(Mention).check(Schema.isMaxLength(256));

/**
 * Why `mentions` do not fit `body`, or undefined when each covers its own `@target`, in order. One
 * that covers other text is a selection its author has since edited, so it is never honoured.
 */
export const mentionsProblem = (
  body: string,
  mentions: ReadonlyArray<Mention>,
): string | undefined => {
  let from = 0;
  for (const { target, start, end } of mentions) {
    if (start < from || end <= start)
      return "A Message's mentions must be in order, without overlap.";
    if (end > body.length || body.slice(start, end) !== `@${target}`)
      return `A mention of ${target} does not cover "@${target}" in its Message's text.`;
    from = end;
  }
  return undefined;
};

const StoredMentions = Schema.fromJsonString(Mentions);
export const encodeMentions = Schema.encodeSync(StoredMentions);
const decodeMentions = Schema.decodeSync(StoredMentions);

/** A Message row's mentions; a Message sent without any stores null. */
export const storedMentions = (stored: string | null | undefined): ReadonlyArray<Mention> =>
  stored == null ? [] : decodeMentions(stored);

/** A path in a code span, whose fence is longer than any run of backticks the path holds. */
const codeSpan = (path: string) => {
  const runs = path.match(/`+/g) ?? [];
  if (runs.length === 0) return `\`${path}\``;
  const fence = "`".repeat(Math.max(...runs.map((run) => run.length)) + 1);
  return `${fence} ${path} ${fence}`;
};

/**
 * The body as its harness reads it (#902): each selected path in a code span, without its `@`,
 * which would make Claude Code attach the file's contents. A skill's `@name` stays. A body cut
 * short for display keeps a mention it no longer holds whole as text.
 */
export const deliveredBody = (body: string, mentions: ReadonlyArray<Mention>): string => {
  let text = "";
  let from = 0;
  for (const { kind, target, start, end } of mentions) {
    if (kind === "skill" || end > body.length) continue;
    text += body.slice(from, start) + codeSpan(target);
    from = end;
  }
  return text + body.slice(from);
};
