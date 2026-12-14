/**
 * Splits a command the way a POSIX shell reads its quotes and backslashes, and evaluates nothing:
 * `$HOME`, `$(…)`, `;` and `*` stay as written. Like the `shell_words` crate, except that a `#`
 * starts no comment.
 */
const PIECE = /(\s+)|'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])|([^\s'"\\]+)/y;

/** The words of `text`, or null when a quote or an escape in it is unfinished. */
export const shellWords = (text: string): ReadonlyArray<string> | null => {
  const words: Array<string> = [];
  let word: string | null = null;
  for (let at = 0; at < text.length; at = PIECE.lastIndex) {
    PIECE.lastIndex = at;
    const match = PIECE.exec(text);
    if (match === null) return null;
    const [, space, single, double, escaped, plain] = match;
    if (space !== undefined) {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    const inDouble = double?.replace(/\\([$`"\\\n])/g, (_, each: string) =>
      each === "\n" ? "" : each,
    );
    // An escaped line end joins two lines, and is no character or word of its own.
    if (escaped === "\n") continue;
    word = (word ?? "") + (single ?? inDouble ?? escaped ?? plain ?? "");
  }
  if (word !== null) words.push(word);
  return words;
};
