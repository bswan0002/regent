/**
 * Like t3code's ChatMarkdown and markdownStreamBlocks, keep code literal through an open
 * fence. Work one line at a time, so an unfinished reply needn't form a valid document.
 */
import { cells, type Line, type Seg, seg } from "./line.ts";

/** Discard terminal instructions, including unterminated strings in a partial reply. */
export const safeChatText = (text: string): string =>
  text
    .toWellFormed()
    .replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/g, "")
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/g, "");

export interface MarkdownRow {
  readonly line: Line;
  readonly offset: number;
  /** At a soft wrap, the space removed between this row and the previous one. */
  readonly join?: string;
  /** Exclude the first segment (gutter) or the entire row (language) when copying. */
  readonly decoration?: "gutter" | "language";
  /** Positions of the first of each tab's four spaces in a literal code line. */
  readonly tabs?: ReadonlySet<number>;
}

const markup = new RegExp(
  [
    /\\[\\`*_[\]|]/.source,
    /(?<ticks>`{1,3})(?<code>[^`]+)\k<ticks>/.source,
    /\[(?<label>[^[\]]+)\]\((?<href>https?:\/\/[^\s()<>]+)\)|<(?<auto>https?:\/\/[^\s<>]+)>/.source,
    /\*\*(?!\s)(?<strong>[^*]+?)(?<!\s)\*\*|(?<!\w)__(?!\s)(?<heavy>[^_]+?)(?<!\s)__(?!\w)/.source,
    /(?<![\w*])\*(?!\s)(?<em>[^*]+?)(?<!\s)\*(?![\w*])|(?<!\w)_(?!\s)(?<italic>[^_]+?)(?<!\s)_(?!\w)/
      .source,
  ].join("|"),
  "g",
);

const inline = (text: string, nested = true): Line => {
  const parts: Seg[] = [];
  let from = 0;
  for (const match of text.matchAll(markup)) {
    const { code, label, href, auto, strong, heavy, em, italic } = match.groups!;
    const target = href ?? auto;
    const span = strong ?? heavy ?? em ?? italic;
    if (from < match.index) parts.push(seg(text.slice(from, match.index)));
    if (code !== undefined) parts.push(seg(code, "info"));
    else if (target !== undefined) {
      const url = target.length <= 2048 && !target.includes("\\") ? URL.parse(target) : null;
      parts.push(
        url && !url.username && !url.password && url.href.length <= 2048
          ? { text: label ?? target, link: url.href, underline: true, role: "accent" }
          : seg(match[0]),
      );
    } else if (span !== undefined) {
      const style = strong || heavy ? { bold: true } : { italic: true };
      for (const part of nested && /[`*_[<]/.test(span) ? inline(span, false) : [seg(span)])
        parts.push({ ...part, ...style });
    } else parts.push(seg(match[0].slice(1)));
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push(seg(text.slice(from)));
  return parts;
};

const clusters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A wrapping delimiter counts towards the anchor even if it falls off the right edge. */
const wrap = (
  rows: MarkdownRow[],
  line: Line,
  width: number,
  offset: number,
  options: {
    readonly marker?: string;
    readonly kind?: "code" | "quote" | "language" | "literal";
    readonly tabs?: ReadonlySet<number>;
  } = {},
) => {
  const { marker, kind, tabs } = options;
  const literal = kind === "literal" || kind === "code";
  let prefix = marker ?? (kind && kind !== "literal" ? "│ " : "");
  const reserve = cells(prefix);
  if (reserve + 2 > width) prefix = "";
  const hanging = marker ? " ".repeat(prefix.length) : prefix;
  const room = width - (prefix ? reserve : 0);
  let join: string | undefined;
  const emit = (parts: Line) => {
    rows.push({
      line: prefix ? [seg(prefix, "muted"), ...parts] : parts,
      offset,
      ...(join === undefined ? {} : { join }),
      ...(tabs ? { tabs } : {}),
      ...(kind === "language"
        ? { decoration: "language" }
        : prefix && prefix === hanging
          ? { decoration: "gutter" }
          : {}),
    });
  };
  if (line.reduce((n, part) => n + part.text.length, 0) <= room && cells(line) <= room) {
    emit(line);
    return;
  }

  // Measure only up to the right edge. A whole reply may be one long unbroken word.
  let widths: Map<string, number> | undefined;
  const glyph = (text: string) => {
    if (text.length === 1 && text.charCodeAt(0) < 128) return 1;
    widths ??= new Map();
    const seen = widths.get(text);
    if (seen !== undefined) return seen;
    const count = cells(text);
    widths.set(text, count);
    return count;
  };
  const measure = (word: string) => {
    if (word.length <= room) return cells(word);
    let size = 0;
    for (const { segment } of clusters.segment(word)) {
      size += glyph(segment);
      if (size > room) break;
    }
    return size;
  };

  let at = offset;
  let used = 0;
  let current: Seg[] = [];
  const end = () => {
    let removed = "";
    if (!literal) {
      while (current.length) {
        const last = current.at(-1)!;
        if (!last.text.endsWith(" ")) break;
        const trimmed = last.text.trimEnd();
        removed = last.text.slice(trimmed.length) + removed;
        if (trimmed) {
          current[current.length - 1] = { ...last, text: trimmed };
          break;
        }
        current.pop();
      }
    }
    emit(current);
    join = removed;
    current = [];
    used = 0;
    prefix = hanging;
    offset = at;
  };

  for (const part of line) {
    let run = "";
    const flush = () => {
      if (run) current.push({ ...part, text: run });
      run = "";
    };
    for (const { 0: word } of part.text.matchAll(/ +|[^ ]+/g)) {
      const size = measure(word);
      if (!literal && used && used + size > room) {
        flush();
        end();
        if (word.startsWith(" ")) {
          join = (join ?? "") + word;
          at += word.length;
          offset = at;
          continue;
        }
      }
      if (used + size <= room) {
        run += word;
        at += word.length;
        used += size;
        continue;
      }
      for (const { segment } of clusters.segment(word)) {
        const count = glyph(segment);
        if (used && used + count > room) {
          flush();
          end();
        }
        run += count > room ? "�" : segment;
        used += count > room ? 1 : count;
        at += segment.length;
      }
    }
    flush();
  }
  if (current.length) end();
};

const columns = (source: string) =>
  source
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((field) => field.trim());

/** A narrow table wraps each row. Padding wider tables can't shift the anchors that follow. */
const table = (
  lines: readonly string[],
  start: number,
  width: number,
  rows: MarkdownRow[],
  offset: number,
) => {
  const rule = lines[start + 1];
  if (!rule?.includes("|")) return;
  const fields = columns(rule);
  if (fields.length < 2 || fields.length > 16 || !fields.every((field) => /^:?-+:?$/.test(field)))
    return;
  const sizes = fields.map(() => 0);
  const body: Line[][] = [];
  let i = start;
  while (i < lines.length && lines[i]!.includes("|")) {
    const values = columns(lines[i]!);
    if (values.length !== sizes.length) break;
    const row = values.map((field) => inline(field));
    row.forEach((parts, col) => {
      sizes[col] = Math.max(sizes[col]!, cells(parts));
    });
    body.push(row);
    i += i === start ? 2 : 1;
  }
  if (!body.length) return;
  const align = sizes.reduce((n, x) => n + x + 3, -3) <= width;
  for (const [index, row] of body.entries()) {
    const line: Seg[] = [];
    let length = 0;
    row.forEach((parts, col) => {
      if (col > 0) {
        line.push(seg(" │ ", "muted"));
        length += 3;
      }
      for (const part of parts) {
        line.push(index === 0 ? { ...part, bold: true } : part);
        length += part.text.length;
      }
      if (align && col < sizes.length - 1) line.push(seg(" ".repeat(sizes[col]! - cells(parts))));
    });
    wrap(rows, line, width, offset);
    offset += length + 1;
  }
  return { next: i, offset };
};

/** A UTF-16 anchor per source line, plus its offset in the unwrapped display. Tables use their compact form. */
export const chatMarkdown = (
  text: string,
  width: number,
  plain: boolean | "literal" = false,
): readonly MarkdownRow[] => {
  const rows: MarkdownRow[] = [];
  if (width < 1) return rows;
  const clean = safeChatText(text);
  const original = !plain && clean.includes("\t") ? clean.split("\n") : undefined;
  const lines = clean.replaceAll("\t", "    ").split("\n");
  let offset = 0;
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const source = lines[i]!;
    const start = offset;
    offset += source.length + 1;
    if (plain) {
      wrap(rows, [seg(source)], width, start, plain === "literal" ? { kind: "literal" } : {});
      continue;
    }
    const boundary = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(source);
    if (fence !== undefined) {
      if (boundary && boundary[1]!.startsWith(fence) && !boundary[2]!.trim()) fence = undefined;
      else {
        const raw = original?.[i];
        let tabs: Set<number> | undefined;
        if (raw && raw !== source) {
          tabs = new Set();
          for (const tab of raw.matchAll(/\t/g)) tabs.add(start + tab.index + 3 * tabs.size);
        }
        wrap(rows, [seg(source)], width, start, { kind: "code", ...(tabs ? { tabs } : {}) });
      }
      continue;
    }
    // Markdown paragraphs can share a single blank row. Advance the source
    // offset for every newline, including ones with no corresponding row.
    if (source === "" && lines[i - 1] === "") continue;
    if (boundary && !(boundary[1]![0] === "`" && boundary[2]!.includes("`"))) {
      fence = boundary[1];
      const language = boundary[2]!.trim();
      if (language) wrap(rows, [seg(language, "muted")], width, start, { kind: "language" });
      continue;
    }
    if (source.includes("|")) {
      const block = table(lines, i, width, rows, start);
      if (block) {
        offset = block.offset;
        i = block.next - 1;
        continue;
      }
    }
    const heading = /^ {0,3}#{1,6} +(.+)$/.exec(source);
    const bullet = /^( *)([-+*]|\d{1,9}[.)]) +(.+)$/.exec(source);
    const quote = /^ {0,3}> ?(.*)$/.exec(source);
    if (heading)
      wrap(
        rows,
        inline(heading[1]!).map((part) => ({ ...part, bold: true })),
        width,
        start,
      );
    else if (bullet) {
      const marker = bullet[1]! + (bullet[2]!.length === 1 ? "•" : bullet[2]!) + " ";
      wrap(rows, inline(bullet[3]!), width, start, { marker });
    } else if (quote) wrap(rows, inline(quote[1]!), width, start, { kind: "quote" });
    else wrap(rows, inline(source), width, start);
  }
  return rows;
};
