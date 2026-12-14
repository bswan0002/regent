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
  /** A skill's file, only where its harness has several skills of that name (#903). */
  path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  /** Where its `@target` stands in the Message's body, in UTF-16 code units; `end` is exclusive. */
  start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  end: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type Mention = typeof Mention.Type;

/** The composer drops these characters, so nothing named with one can be mentioned. */
export const UNWRITABLE = /[\x00-\x1f\x7f-\x9f�\p{Bidi_Control}]/u;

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

/** A skill a prompt's author selected, with its file where its harness has several of that name. */
export interface SelectedSkill {
  readonly name: string;
  readonly path?: string;
}

/**
 * How a prompt's text names its author's skills (#904). The default is the text that works by
 * itself: names in code spans, and a note that asks the agent to load them. A Driver that loads
 * them its harness's own way says so here, so the agent does not load them a second time.
 */
export interface SkillForm {
  /** How the harness itself writes a skill's name. */
  readonly name?: (name: string) => string;
  /** What follows the text: `load` asks for the skills, and `loaded` says they are there. */
  readonly note?: "load" | "loaded" | "none";
  /** The files of skills by name, for an agent that its harness may not tell of them. */
  readonly files?: ReadonlyMap<string, string>;
}

/** The skills selected in `mentions`, each once, in the order the text first names them. */
export const selectedSkills = (mentions: ReadonlyArray<Mention>): ReadonlyArray<SelectedSkill> => {
  const found = new Map<string, SelectedSkill>();
  for (const { kind, target, path } of mentions) {
    const key = `${target}\n${path ?? ""}`;
    if (kind !== "skill" || found.has(key)) continue;
    found.set(key, { name: target, ...(path === undefined ? {} : { path }) });
  }
  return [...found.values()];
};

/**
 * The body with each selected path and skill in a code span, without its `@`, which would make
 * Claude Code attach a file's contents. A body cut short for display keeps a mention it no longer
 * holds whole as text.
 */
export const inlineMentions = (
  body: string,
  mentions: ReadonlyArray<Mention>,
  form: SkillForm = {},
): string => {
  const skills = new Set(mentions.flatMap(({ kind, target }) => (kind === "skill" ? target : [])));
  let text = "";
  let from = 0;
  for (const { kind, target, path, start, end } of mentions) {
    if (end > body.length) continue;
    // A path with a selected skill's name must not read as the skill.
    const name = kind !== "skill" && skills.has(target) ? `./${target}` : target;
    // Each use says its file, or a later one of two skills with one name could be either.
    const file = path === undefined ? "" : ` (${codeSpan(path)})`;
    const written = kind === "skill" && form.name !== undefined ? form.name(name) : codeSpan(name);
    text += body.slice(from, start) + written + file;
    from = end;
  }
  return text + body.slice(from);
};

/**
 * Asks for the skills a Message's author selected (#903), in the order its text names them, or
 * says that they are loaded. Text alone starts no skill, so this says what to do with the names.
 */
const skillNote = (mentions: ReadonlyArray<Mention>, form: SkillForm): string | undefined => {
  const { note = "load", files } = form;
  const skills = selectedSkills(mentions);
  if (skills.length === 0 || note === "none") return undefined;
  const names = skills
    .map(({ name, path = files?.get(name) }) =>
      path === undefined ? codeSpan(name) : `${codeSpan(name)} (${codeSpan(path)})`,
    )
    .join(", ");
  const what =
    skills.length === 1
      ? `${names} above is a skill of yours that the author of this Message selected.`
      : `${names} above are skills of yours that the author of this Message selected.`;
  if (note === "loaded") {
    return skills.length === 1
      ? `[regent: ${what} It is loaded already, so don't load it again. Use it as the Message says.]`
      : `[regent: ${what} They are loaded already, so don't load them again. Use each one where the Message names it, in the Message's order.]`;
  }
  return skills.length === 1
    ? `[regent: ${what} Load it and use it as the Message says. If you can't load it, say so.]`
    : `[regent: ${what} Load each one and use it where the Message names it, in the Message's order. If you can't load one, say so.]`;
};

/** The body as its harness reads it: its mentions as text, then what to do with its skills. */
export const deliveredBody = (
  body: string,
  mentions: ReadonlyArray<Mention>,
  form: SkillForm = {},
): string => {
  const note = skillNote(mentions, form);
  const text = inlineMentions(body, mentions, form);
  return note === undefined ? text : `${text}\n\n${note}`;
};
