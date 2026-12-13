/**
 * Like t3code's ChatMarkdown and markdownStreamBlocks, keep code literal through an open
 * fence. Work block by block over source lines, so an unfinished reply needn't form a valid
 * document and every row keeps an anchor in its source.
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

const linked = (label: string, href: string, source: string): Line => {
  if (!/^https?:\/\//.test(href)) {
    // A terminal cannot open a relative path. Say where it points.
    if (!/[./#]/.test(href)) return [seg(source)];
    return label.replaceAll("`", "") === href
      ? inline(label)
      : [...inline(label), seg(" (" + href + ")")];
  }
  const url = href.length <= 2048 && !href.includes("\\") ? URL.parse(href) : null;
  return url && !url.username && !url.password && url.href.length <= 2048
    ? inline(label).map((part) => ({
        ...part,
        link: url.href,
        underline: true,
        role: "accent" as const,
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
    if (code !== undefined) add(seg(/^ .*[^ ].* $/s.test(code) ? code.slice(1, -1) : code, "info"));
    else if (href !== undefined) for (const part of linked(label!, href, source)) add(part);
    else if (auto !== undefined)
      for (const part of linked(auto, auto, source)) add({ ...part, text: auto });
    else if (run === undefined) add(seg(escaped ?? url!));
    else {
      const before = text[match.index - 1] ?? " ";
      const after = text[from] ?? " ";
      const glob = before === "/" && (after === "/" || run === "*");
      const word = run[0] === "_" || run === "*";
      const outside = run[0] === "_" ? /^(?:[\w/]|\.\w)/ : /^\w/;
      const usable = run.length <= 3 && !glob;
      const opens = usable && /\S/.test(after) && !(word && /[\w/]/.test(before));
      const closes =
        usable && /\S/.test(before) && !(word && outside.test(text.slice(from, from + 2)));
      const markers = run.length === 3 ? [run.slice(1), run.slice(2)] : [run];
      if (closes) markers.sort((a, b) => nearest(b) - nearest(a));
      for (const marker of markers) {
        const start = closes ? nearest(marker) : -1;
        add(seg(marker));
        const end = pieces.length - 1;
        if (start >= 0) {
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
  } = {},
) => {
  const { marker, kind, tabs } = options;
  const literal = kind === "literal" || kind === "code";
  let prefix = marker ?? (kind && kind !== "literal" ? "│ " : "");
  const reserve = cells(prefix);
  if (reserve + 2 > width) {
    // A list number is content. It can still lead the text it cannot hang.
    if (marker?.trim()) line = [seg(marker.trimStart(), "muted"), ...line];
    prefix = "";
  }
  const hanging = marker && prefix ? " ".repeat(reserve) : prefix;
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

interface Source {
  readonly text: string;
  readonly at: number;
  readonly tabs?: ReadonlySet<number>;
}

const FENCE = /^( *)(`{3,}|~{3,})(.*)$/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const HEADING = /^ {0,3}#{1,6} +(.+)$/;
const QUOTE = /^ {0,3}> ?/;
const BULLET = /^( *)([-+*]|\d{1,9}[.)]) +(.+)$/;

const fenceOf = (text: string) => {
  const match = FENCE.exec(text);
  return match && !(match[2]![0] === "`" && match[3]!.includes("`")) ? match : undefined;
};

const columns = (source: string) =>
  source
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((field) => field.trim().replaceAll("\\|", "|"));

/** The header's fields where a table starts, or nothing. */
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
    RULE.test(text) ||
    HEADING.test(text) ||
    QUOTE.test(text) ||
    BULLET.test(text) ||
    !!fenceOf(text) ||
    !!tableAt(lines, at)
  );
};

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
const columnWidths = (rows: readonly (readonly Line[])[], width: number) => {
  const count = rows[0]!.length;
  const inside = width - 3 * count - 1;
  if (inside < count) return;
  const natural = Array.from({ length: count }, () => 1);
  const words = Array.from({ length: count }, () => 1);
  for (const row of rows)
    row.forEach((cell, col) => {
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

/** Spread the rows drawn for one source line over it. A resize returns to the same place in it. */
const spread = (rows: MarkdownRow[], drawn: readonly MarkdownRow[], { at, text }: Source) =>
  drawn.forEach((row, i) =>
    rows.push({ ...row, offset: at + ((text.length + 1) * i) / drawn.length }),
  );

const bordered = (
  rows: MarkdownRow[],
  sources: readonly Source[],
  body: readonly (readonly Line[])[],
  sizes: readonly number[],
) => {
  const border = (left: string, middle: string, right: string): MarkdownRow => ({
    offset: 0,
    line: [seg(left + sizes.map((size) => "─".repeat(size + 2)).join(middle) + right, "muted")],
  });
  const drawn = body.map((row) => {
    const wrapped = row.map((cell, col) => {
      const lines: MarkdownRow[] = [];
      wrap(lines, cell, sizes[col]!, 0);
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
  const last = drawn.length - 1;
  const bottom = border("└", "┴", "┘");
  spread(rows, [border("┌", "┬", "┐"), ...drawn[0]!], sources[0]!);
  spread(rows, [border("├", "┼", "┤"), ...(last ? [] : [bottom])], sources[1]!);
  for (let i = 1; i <= last; i++)
    spread(
      rows,
      [...drawn[i]!, ...(i === last ? [bottom] : tall ? [border("├", "┼", "┤")] : [])],
      sources[i + 1]!,
    );
};

const labelled = (
  rows: MarkdownRow[],
  sources: readonly Source[],
  [header, ...body]: readonly (readonly Line[])[],
  width: number,
) => {
  if (!body.length) {
    const line = header!.flatMap((cell, col) => (col ? [seg(" │ ", "muted"), ...cell] : cell));
    const drawn: MarkdownRow[] = [];
    wrap(drawn, line, width, 0);
    return spread(rows, drawn, sources[0]!);
  }
  body.forEach((row, i) => {
    const drawn: MarkdownRow[] = [];
    row.forEach((cell, col) => {
      const label = header![col]!;
      wrap(
        drawn,
        label.length ? [...label, seg(cell.length ? ": " : ":", "muted"), ...cell] : cell,
        width,
        0,
      );
    });
    if (i < body.length - 1) drawn.push({ line: [], offset: 0 });
    spread(rows, drawn, sources[i + 2]!);
  });
};

/** Returns the line after the table. An oversized header stays as its source text. */
const table = (lines: readonly Source[], start: number, width: number, rows: MarkdownRow[]) => {
  const header = tableAt(lines, start);
  if (!header) return;
  let end = start + 2;
  while (end < lines.length && lines[end]!.text.includes("|") && !startsBlock(lines, end)) end++;
  const count = header.length;
  // Both layouts repeat something from the header on every row.
  const repeated = header.reduce((n, field) => n + field.length + 1, 0);
  if (repeated > 512 && repeated * (end - start) > 65_536) return;
  const body: Line[][] = [
    header.map((field) => inline(field).map((part) => ({ ...part, bold: true }))),
  ];
  for (let i = start + 2; i < end; i++) {
    const fields = columns(lines[i]!.text);
    // GFM drops extra fields. They are usually code with an unescaped pipe, so keep them.
    if (fields.length > count) fields.push(fields.splice(count - 1).join(" | "));
    body.push(header.map((_, col) => inline(fields[col] ?? "")));
  }
  const sources = lines.slice(start, end);
  const sizes = columnWidths(body, width);
  if (sizes) bordered(rows, sources, body, sizes);
  else labelled(rows, sources, body, width);
  return end;
};

const GUTTER = "│ ";

const layout = (lines: readonly Source[], width: number, depth = 0): readonly MarkdownRow[] => {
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
      rows.push({ line: [seg("─".repeat(Math.min(width, 80)), "muted")], offset: at });
      continue;
    }
    const heading = HEADING.exec(text)?.[1]!
      .trimEnd()
      .replace(/(?<! ) +#+$/, "");
    if (heading) {
      wrap(
        rows,
        inline(heading).map((part) => ({ ...part, bold: true })),
        width,
        at,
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
      for (const row of layout(inside, roomy ? width - cells(GUTTER) : width, depth + 1)) {
        if (!roomy) rows.push(row);
        else if (row.decoration === "gutter")
          rows.push({
            ...row,
            line: [seg(GUTTER + row.line[0]!.text, "muted"), ...row.line.slice(1)],
          });
        else rows.push({ decoration: "gutter", ...row, line: [seg(GUTTER, "muted"), ...row.line] });
      }
      continue;
    }
    const bullet = BULLET.exec(text);
    const block = [bullet ? bullet[3]! : text];
    const first = i;
    while (text.trim() && i + 1 < lines.length && !startsBlock(lines, i + 1))
      block.push(lines[++i]!.text);
    for (const [n, line] of inlineLines(block.join("\n")).entries()) {
      const offset = lines[first + n]!.at;
      if (bullet && n === 0) {
        const marker = bullet[1]! + (bullet[2]!.length === 1 ? "•" : bullet[2]!) + " ";
        wrap(rows, line, width, offset, { marker });
        continue;
      }
      const [start, ...rest] = line;
      const indent = start && !start.role ? start.text.length - start.text.trimStart().length : 0;
      if (indent && 2 * indent < width)
        wrap(rows, [{ ...start!, text: start!.text.slice(indent) }, ...rest], width, offset, {
          marker: " ".repeat(indent),
        });
      else wrap(rows, line, width, offset);
    }
  }
  return rows;
};

/** A UTF-16 anchor per row: its source line, plus an offset into what that line displays. */
export const chatMarkdown = (
  text: string,
  width: number,
  plain: boolean | "literal" = false,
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
  if (!plain) return layout(lines, width);
  const rows: MarkdownRow[] = [];
  for (const line of lines)
    wrap(rows, [seg(line.text)], width, line.at, plain === "literal" ? { kind: "literal" } : {});
  return rows;
};
