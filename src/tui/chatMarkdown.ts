/**
 * Like t3code's ChatMarkdown and markdownStreamBlocks, keep code literal through an open
 * fence. Work block by block over source lines, so an unfinished reply needn't form a valid
 * document and every row keeps an anchor in its source.
 */
import { cells, type Line, type Seg, seg } from "./line.ts";
import type { Role } from "./theme.ts";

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
  /** Exclude the first segment (gutter) or the entire row (label, spacer) when copying. */
  readonly decoration?: "gutter" | "label" | "spacer";
  /** Positions of the first of each tab's four spaces in a literal code line. */
  readonly tabs?: ReadonlySet<number>;
}

/** Prose past this many cells is hard to read. Tables, code and output use the whole pane. */
const PROSE = 100;

/** Read whole before any delimiter, so a marker in code or a URL stays literal. */
const markup = new RegExp(
  [
    /\\(?<escaped>[!-/:-@[-`{-~])/.source,
    /(?<!`)(?<ticks>`+)(?!`)(?<code>[^]*?[^`])\k<ticks>(?!`)/.source,
    /\[(?<label>(?:[^[\]`]|`[^`]*`)+)\]\((?<href>[^\s()<>]+)\)|<(?<auto>https?:\/\/[^\s<>]+)>/
      .source,
    /(?<url>https?:\/\/[^\s<>*`]+)/.source,
    /(?<run>\*+|_+)/.source,
  ].join("|"),
  "g",
);

interface Piece {
  seg: Seg;
  /** The change in nesting from this piece on. */
  bold: number;
  italic: number;
}

const linked = (label: Line, href: string, source: string): Line => {
  if (!/^https?:\/\//.test(href)) {
    // A terminal cannot open a relative path. Say where it points.
    if (!/[./#]/.test(href)) return [seg(source)];
    const shown = label.map((part) => part.text).join("");
    return shown === href ? label : [...label, seg(" (" + href + ")")];
  }
  const url = href.length <= 2048 && !href.includes("\\") ? URL.parse(href) : null;
  return url && !url.username && !url.password && url.href.length <= 2048
    ? label.map((part) => ({
        ...part,
        link: url.href,
        underline: true,
        role: "link" as const,
      }))
    : [seg(source)];
};

/**
 * CommonMark's delimiter stack, with one stack per marker so an unmatched run costs nothing.
 * Stricter about a slash or a word beside a marker, which in a review is a glob, a path or a sum.
 */
const inline = (text: string): Line => {
  const pieces: Piece[] = [];
  const add = (part: Seg) => pieces.push({ seg: part, bold: 0, italic: 0 });
  const open = new Map<string, number[]>();
  const nearest = (marker: string) => open.get(marker)?.at(-1) ?? -1;
  let from = 0;
  for (const match of text.matchAll(markup)) {
    const { escaped, code, label, href, auto, url, run } = match.groups!;
    const source = match[0];
    if (from < match.index) add(seg(text.slice(from, match.index)));
    from = match.index + source.length;
    if (code !== undefined) {
      const padded = code.startsWith(" ") && code.endsWith(" ") && code.trim();
      add(seg(padded ? code.slice(1, -1) : code, "code"));
    } else if (href !== undefined)
      for (const part of linked(inline(label!), href, source)) add(part);
    else if (auto !== undefined) for (const part of linked([seg(auto)], auto, source)) add(part);
    else if (run === undefined) add(seg(escaped ?? url!));
    else {
      const before = text[match.index - 1] ?? " ";
      const after = text[from] ?? " ";
      const glob = before === "/" && (after === "/" || run === "*");
      const word = run[0] === "_" || run === "*";
      const usable = run.length <= 3 && !glob;
      const opens = usable && /\S/.test(after) && !(word && /[\w/]/.test(before));
      const closes =
        usable &&
        /\S/.test(before) &&
        !(word && /^(?:[\w/]|\.\w)/.test(text.slice(from, from + 2)));
      const markers = run.length === 3 ? [run.slice(1), run.slice(2)] : [run];
      if (closes) markers.sort((a, b) => nearest(b) - nearest(a));
      for (const marker of markers) {
        const start = closes ? nearest(marker) : -1;
        add(seg(marker));
        const end = pieces.length - 1;
        // Two globs, as in "**/a.ts and src/**", not a span between slashes.
        const globs = before === "/" && pieces[start + 1]!.seg.text.startsWith("/");
        if (start >= 0 && !globs) {
          const style = marker.length === 2 ? "bold" : "italic";
          pieces[start]!.seg = pieces[end]!.seg = seg("");
          pieces[start]![style]++;
          pieces[end]![style]--;
          // A marker left open inside the span belongs to the text.
          for (const marks of open.values()) while ((marks.at(-1) ?? -1) >= start) marks.pop();
        } else if (opens) {
          const marks = open.get(marker);
          if (marks) marks.push(end);
          else open.set(marker, [end]);
        }
      }
    }
  }
  if (from < text.length) add(seg(text.slice(from)));
  const parts: Seg[] = [];
  let plain = "";
  let bold = 0;
  let italic = 0;
  const flush = () => {
    if (plain)
      parts.push({
        text: plain,
        ...(bold ? { bold: true } : {}),
        ...(italic ? { italic: true } : {}),
      });
    plain = "";
  };
  for (const piece of pieces) {
    if (piece.bold || piece.italic) flush();
    bold += piece.bold;
    italic += piece.italic;
    if (piece.seg.role || piece.seg.link) {
      flush();
      parts.push({
        ...piece.seg,
        ...(bold ? { bold: true } : {}),
        ...(italic ? { italic: true } : {}),
      });
    } else plain += piece.seg.text;
  }
  flush();
  return parts;
};

/** A span may cross the author's own line breaks, which stay. */
const inlineLines = (text: string): Seg[][] => {
  const lines: Seg[][] = [[]];
  for (const part of inline(text))
    for (const [i, piece] of part.text.split("\n").entries()) {
      if (i) lines.push([]);
      if (piece) lines.at(-1)!.push({ ...part, text: piece });
    }
  return lines;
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
    readonly kind?: "code" | "language" | "literal";
    readonly tabs?: ReadonlySet<number>;
    /** How far a path or URL too long for the width may run before it breaks. */
    readonly wide?: number;
  } = {},
) => {
  const { marker, kind, tabs, wide = width } = options;
  const literal = kind === "literal" || kind === "code";
  let prefix = marker ?? (kind && kind !== "literal" ? "│ " : "");
  const reserve = cells(prefix);
  if (reserve + 2 > width) {
    // A list number is content. It can still lead the text it cannot hang.
    if (marker?.trim()) line = [seg(marker.trimStart(), "list"), ...line];
    prefix = "";
  }
  const hanging = marker && prefix ? " ".repeat(reserve) : prefix;
  const room = width - (prefix ? reserve : 0);
  const limit = wide - (prefix ? reserve : 0);
  let join: string | undefined;
  const emit = (parts: Line) => {
    rows.push({
      line: prefix ? [seg(prefix, marker ? "list" : "muted"), ...parts] : parts,
      offset,
      ...(join === undefined ? {} : { join }),
      ...(tabs ? { tabs } : {}),
      ...(kind === "language"
        ? { decoration: "label" }
        : prefix && (!marker || join !== undefined)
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
    if (word.length <= limit) return cells(word);
    let size = 0;
    for (const { segment } of clusters.segment(word)) {
      size += glyph(segment);
      if (size > limit) break;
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
        if (used && used + count > limit) {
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

interface Source {
  readonly text: string;
  readonly at: number;
  readonly tabs?: ReadonlySet<number>;
}

const FENCE = /^( *)(`{3,}|~{3,})(.*)$/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const HEADING = /^ {0,3}(#{1,6}) +(.+)$/;
const QUOTE = /^ {0,3}> ?/;
const BULLET = /^( *)([-+*]|\d{1,9}[.)]) +(.+)$/;

const fenceOf = (text: string) => {
  const match = FENCE.exec(text);
  return match && !(match[2]![0] === "`" && match[3]!.includes("`")) ? match : undefined;
};

const unwrapped = (source: string) => source.trim().replace(/^\||(?<!\\)\|$/g, "");
const field = (text: string) => text.trim().replaceAll("\\|", "|");
const columns = (source: string) =>
  unwrapped(source)
    .split(/(?<!\\)\|/)
    .map(field);

/**
 * GFM splits code at an unescaped pipe and drops the extra fields. Where a row has too many, keep
 * its code whole, then keep whatever is still left over in the last column.
 */
const fieldsOf = (source: string, count: number) => {
  const fields = columns(source);
  if (fields.length <= count) return fields;
  const text = unwrapped(source);
  const whole: string[] = [];
  let from = 0;
  for (const match of text.matchAll(/(`+)[^`]*\1|\\.|\|/g)) {
    if (match[0] !== "|" || whole.length === count - 1) continue;
    whole.push(field(text.slice(from, match.index)));
    from = match.index + 1;
  }
  whole.push(field(text.slice(from)));
  return whole;
};

const tableAt = (lines: readonly Source[], at: number) => {
  const rule = lines[at + 1]?.text;
  if (!rule?.includes("|") || !lines[at]!.text.includes("|")) return;
  const fields = columns(rule);
  if (!fields.every((field) => /^:?-+:?$/.test(field))) return;
  const header = columns(lines[at]!.text);
  return header.length === fields.length ? header : undefined;
};

const startsBlock = (lines: readonly Source[], at: number) => {
  const { text } = lines[at]!;
  return (
    !text.trim() ||
    [RULE, HEADING, QUOTE, BULLET].some((pattern) => pattern.test(text)) ||
    !!fenceOf(text) ||
    !!tableAt(lines, at)
  );
};

/** A body row may have fewer cells than the header. Never pad it before a layout is chosen. */
interface TableRow {
  readonly source: Source;
  readonly cells: readonly Line[];
}

const longestWord = (line: Line, limit: number) => {
  let size = 1;
  for (const word of line
    .map((part) => part.text)
    .join("")
    .split(/ +/)) {
    size = Math.max(size, word.length > 4 * limit ? limit : cells(word));
    if (size >= limit) return limit;
  }
  return size;
};

/**
 * Column widths, or nothing where the columns can't stand side by side. Like pi-tui's Markdown
 * table, start from each column's longest word. Then widen the narrowest first, so a long finding
 * never breaks a short name.
 */
const columnWidths = (rows: readonly TableRow[], width: number) => {
  const count = rows[0]!.cells.length;
  const inside = width - 3 * count - 1;
  if (inside < count) return;
  const natural = Array.from({ length: count }, () => 1);
  const words = Array.from({ length: count }, () => 1);
  for (const row of rows)
    row.cells.forEach((cell, col) => {
      natural[col] = Math.max(natural[col]!, cells(cell));
      words[col] = Math.max(words[col]!, longestWord(cell, 30));
    });
  // Keep a path whole where there is room, else break it before giving up the columns.
  let sizes = words;
  let room = inside - sizes.reduce((sum, size) => sum + size, 0);
  if (room < 0) {
    sizes = words.map((size) => Math.min(size, 16));
    room = inside - sizes.reduce((sum, size) => sum + size, 0);
  }
  if (room < 0) return;
  for (; room > 0; room--) {
    let next = -1;
    for (let col = 0; col < count; col++)
      if (sizes[col]! < natural[col]! && (next < 0 || sizes[col]! < sizes[next]!)) next = col;
    if (next < 0) break;
    sizes[next]!++;
  }
  return sizes;
};

/**
 * Spread the rows drawn for one source line over it. A resize returns to the same place in it.
 * Stop half a character short, where the space above a heading has its anchor.
 */
const spread = (rows: MarkdownRow[], drawn: readonly MarkdownRow[], { at, text }: Source) =>
  drawn.forEach((row, i) =>
    rows.push({ ...row, offset: at + ((text.length + 0.5) * i) / drawn.length }),
  );

const bordered = (
  rows: MarkdownRow[],
  body: readonly TableRow[],
  rule: Source,
  sizes: readonly number[],
) => {
  const border = (left: string, middle: string, right: string): MarkdownRow => ({
    offset: 0,
    line: [seg(left + sizes.map((size) => "─".repeat(size + 2)).join(middle) + right, "muted")],
  });
  const drawn = body.map((row) => {
    const wrapped = sizes.map((size, col) => {
      const lines: MarkdownRow[] = [];
      wrap(lines, row.cells[col] ?? [], size, 0);
      return lines.map(({ line }) => line);
    });
    const height = Math.max(...wrapped.map((lines) => lines.length));
    return Array.from({ length: height }, (_, i): MarkdownRow => {
      const line: Seg[] = [];
      wrapped.forEach((lines, col) => {
        const part = lines[i] ?? [];
        line.push(seg(col ? " │ " : "│ ", "muted"), ...part);
        line.push(seg(" ".repeat(sizes[col]! - cells(part))));
      });
      line.push(seg(" │", "muted"));
      return { line, offset: 0 };
    });
  });
  // One line per row reads well without a rule between them.
  const tall = drawn.slice(1).some((lines) => lines.length > 1);
  const divider = border("├", "┼", "┤");
  const bottom = border("└", "┴", "┘");
  const last = body.length - 1;
  body.forEach(({ source }, i) => {
    if (i === 0) {
      spread(rows, [border("┌", "┬", "┐"), ...drawn[0]!], source);
      spread(rows, last ? [divider] : [divider, bottom], rule);
    } else spread(rows, [...drawn[i]!, ...(i === last ? [bottom] : tall ? [divider] : [])], source);
  });
};

const labelled = (rows: MarkdownRow[], [header, ...body]: readonly TableRow[], width: number) => {
  if (!body.length) {
    const line = header!.cells.flatMap((cell, col) =>
      col ? [seg(" │ ", "muted"), ...cell] : cell,
    );
    const drawn: MarkdownRow[] = [];
    wrap(drawn, line, width, 0);
    return spread(rows, drawn, header!.source);
  }
  body.forEach((row, i) => {
    const drawn: MarkdownRow[] = [];
    row.cells.forEach((cell, col) => {
      const label = header!.cells[col]!;
      const line = label.length
        ? [...label, seg(cell.length ? ": " : ":", "muted"), ...cell]
        : cell;
      wrap(drawn, line, width, 0);
    });
    if (i < body.length - 1) drawn.push({ line: [], offset: 0 });
    spread(rows, drawn, row.source);
  });
};

const MAX_LABELS = 65_536;

/** Returns the line after the table. One whose labels would dwarf it stays as its source text. */
const table = (lines: readonly Source[], start: number, width: number, rows: MarkdownRow[]) => {
  const header = tableAt(lines, start);
  if (!header) return;
  const body: TableRow[] = [
    {
      source: lines[start]!,
      cells: header.map((text) => inline(text).map((part) => ({ ...part, bold: true }))),
    },
  ];
  let labels = 0;
  let end = start + 2;
  for (; end < lines.length && lines[end]!.text.includes("|") && !startsBlock(lines, end); end++) {
    const source = lines[end]!;
    const fields = fieldsOf(source.text, header.length);
    for (const col of fields.keys()) labels += header[col]!.length + 2;
    body.push({ source, cells: fields.map(inline) });
  }
  const sizes = columnWidths(body, width);
  if (sizes) bordered(rows, body, lines[start + 1]!, sizes);
  else if (labels > MAX_LABELS) return;
  else labelled(rows, body, width);
  return end;
};

const GUTTER = "│ ";

/** Put a bar before the row. One that already has a gutter keeps it, as a single segment. */
export const barred = (row: MarkdownRow, bar: string, role: Role): MarkdownRow =>
  row.decoration === "gutter"
    ? { ...row, line: [seg(bar + row.line[0]!.text, role), ...row.line.slice(1)] }
    : { decoration: "gutter", ...row, line: [seg(bar, role), ...row.line] };

/** A receipt needs some of the Message on screen. A bar, a gutter or a space is not enough. */
export const showsText = ({ line, decoration }: MarkdownRow) =>
  decoration !== "spacer" &&
  line.slice(decoration === "gutter" ? 1 : 0).some((part) => part.text.trim());

const layout = (lines: readonly Source[], width: number, depth = 0): readonly MarkdownRow[] => {
  const measure = Math.min(width, PROSE);
  const rows: MarkdownRow[] = [];
  let fence: { readonly marker: string; readonly indent: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const { text, at, tabs } = lines[i]!;
    const boundary = fenceOf(text);
    if (fence) {
      if (
        boundary?.[2]!.startsWith(fence.marker) &&
        !boundary[3]!.trim() &&
        boundary[1]!.length <= fence.indent + 3
      )
        fence = undefined;
      else {
        // A fence in a list is indented with it. The code starts where the fence does.
        const cut = Math.min(fence.indent, text.length - text.trimStart().length);
        wrap(rows, [seg(text.slice(cut))], width, at + cut, {
          kind: "code",
          ...(tabs ? { tabs } : {}),
        });
      }
      continue;
    }
    // Markdown paragraphs can share a single blank row.
    if (text === "" && lines[i - 1]?.text === "") continue;
    if (boundary) {
      fence = { marker: boundary[2]!, indent: boundary[1]!.length };
      const language = boundary[3]!.trim();
      if (language) wrap(rows, [seg(language, "muted")], width, at, { kind: "language" });
      continue;
    }
    const next = table(lines, i, width, rows);
    if (next !== undefined) {
      i = next - 1;
      continue;
    }
    if (RULE.test(text)) {
      rows.push({ line: [seg("─".repeat(measure), "muted")], offset: at });
      continue;
    }
    const [, level, title] = HEADING.exec(text) ?? [];
    const heading = title?.trimEnd().replace(/(?<! ) +#+$/, "");
    if (heading) {
      if (rows.at(-1)?.line.length) rows.push({ line: [], offset: at - 0.5, decoration: "spacer" });
      const style = { bold: true, ...(level!.length < 3 ? { underline: true } : {}) };
      wrap(
        rows,
        inline(heading).map((part) => ({ role: "heading" as const, ...part, ...style })),
        measure,
        at,
        { wide: width },
      );
      continue;
    }
    if (depth < 4 && QUOTE.test(text)) {
      const inside: Source[] = [];
      for (; i < lines.length; i++) {
        const line = lines[i]!;
        const mark = QUOTE.exec(line.text)?.[0].length;
        if (mark === undefined) break;
        inside.push({ ...line, text: line.text.slice(mark), at: line.at + mark });
      }
      i--;
      const roomy = width >= cells(GUTTER) + 2;
      for (const row of layout(inside, roomy ? width - cells(GUTTER) : width, depth + 1))
        rows.push(roomy ? barred(row, GUTTER, "muted") : row);
      continue;
    }
    const bullet = BULLET.exec(text);
    const marker = bullet && bullet[1]! + (bullet[2]!.length === 1 ? "•" : bullet[2]!) + " ";
    const nested = bullet && fenceOf(bullet[3]!);
    if (nested) {
      const indent = text.length - bullet[3]!.length;
      wrap(rows, [], width, at, { marker: marker! });
      fence = { marker: nested[2]!, indent };
      const language = nested[3]!.trim();
      if (language)
        wrap(rows, [seg(language, "muted")], width, at + indent + nested[2]!.length, {
          kind: "language",
        });
      continue;
    }
    const block = [bullet ? bullet[3]! : text];
    const first = i;
    while (text.trim() && i + 1 < lines.length && !startsBlock(lines, i + 1))
      block.push(lines[++i]!.text);
    for (const [n, line] of inlineLines(block.join("\n")).entries()) {
      const offset = lines[first + n]!.at;
      if (marker && n === 0) {
        wrap(rows, line, measure, offset, { marker, wide: width });
        continue;
      }
      const [start, ...rest] = line;
      const indent = start && !start.role ? start.text.length - start.text.trimStart().length : 0;
      if (indent && 2 * indent < measure)
        wrap(rows, [{ ...start!, text: start!.text.slice(indent) }, ...rest], measure, offset, {
          marker: " ".repeat(indent),
          wide: width,
        });
      else wrap(rows, line, measure, offset, { wide: width });
    }
  }
  return rows;
};

/**
 * Markdown is what an agent wrote. A prompt and output stay as written, the prompt at a readable
 * width. Literal text also keeps every space where it wraps.
 */
export type TextMode = "markdown" | "prompt" | "output" | "literal";

/** A UTF-16 anchor per row: its source line, plus an offset into what that line displays. */
export const chatMarkdown = (
  text: string,
  width: number,
  mode: TextMode = "markdown",
): readonly MarkdownRow[] => {
  if (width < 1) return [];
  const clean = safeChatText(text);
  const lines: Source[] = [];
  let at = 0;
  for (const raw of clean.split("\n")) {
    const source = raw.replaceAll("\t", "    ");
    let tabs: Set<number> | undefined;
    if (raw !== source) {
      tabs = new Set();
      for (const tab of raw.matchAll(/\t/g)) tabs.add(at + tab.index + 3 * tabs.size);
    }
    lines.push({ text: source, at, ...(tabs ? { tabs } : {}) });
    at += source.length + 1;
  }
  if (mode === "markdown") return layout(lines, width);
  const rows: MarkdownRow[] = [];
  const measure = mode === "prompt" ? Math.min(width, PROSE) : width;
  for (const line of lines)
    wrap(rows, [seg(line.text)], measure, line.at, {
      wide: width,
      ...(mode === "literal" ? { kind: "literal" } : {}),
    });
  return rows;
};
