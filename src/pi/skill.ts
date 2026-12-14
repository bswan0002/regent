/**
 * The one reading of pi's skill expansion (#900), for live echoes, cleared queues, the session
 * file, and recovery. pi 1.10 `agent-session.js` `_expandSkillCommand` replaces `/skill:name args`
 * with the skill's file in a `<skill>` block, then the trimmed arguments. The name ends at the
 * first space. A skill pi does not know stays as it was sent.
 */
const COMMAND = "/skill:";
const CLOSE = "\n</skill>";

export const skillCommand = (name: string, args: string) =>
  args === "" ? `${COMMAND}${name}` : `${COMMAND}${name} ${args}`;

/** What pi did with an input it took: passed it on as sent, or loaded a skill for it. */
export interface PiReading {
  readonly skillLoaded?: string;
}

/**
 * How pi can have made `native` from the input `sent`, or undefined when it can't have. The
 * arguments must be the block's whole tail, so the skill's own text never stands in for them.
 */
export const readingOf = (sent: string, native: string): PiReading | undefined => {
  if (sent === native) return {};
  if (!sent.startsWith(COMMAND)) return undefined;
  const space = sent.indexOf(" ");
  const name = sent.slice(COMMAND.length, space === -1 ? undefined : space);
  const args = space === -1 ? "" : sent.slice(space + 1).trim();
  const open = `<skill name="${name}" location="`;
  const close = args === "" ? CLOSE : `${CLOSE}\n\n${args}`;
  return native.startsWith(open) &&
    native.length >= open.length + close.length &&
    native.endsWith(close)
    ? { skillLoaded: name }
    : undefined;
};

/**
 * A saved prompt as its author typed it, without the skill's path and file. Empty when a block
 * can't be read, so its instructions are never shown as the author's.
 */
export const authoredText = (text: string): string => {
  if (!text.startsWith("<skill ")) return text;
  const name = /^<skill name="([^"]+)" location="/.exec(text)?.[1];
  const end = text.lastIndexOf(CLOSE);
  if (!name || end === -1) return "";
  return skillCommand(name, text.slice(end + CLOSE.length).trim());
};

/** The id of a prompt that pi's live echo and its session file share: when pi created it. */
export const piInputId = (created: unknown): string | undefined =>
  typeof created === "number" ? `pi:${created}` : undefined;
