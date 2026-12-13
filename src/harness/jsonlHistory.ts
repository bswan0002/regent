/** A backwards walk over complete JSONL records. For a tree, the cursor remembers
 * the selected branch's next parent. A rewind must not resurrect a discarded answer. */
// @effect-diagnostics nodeBuiltinImport:off -- Bounded positional reads of the harness's append-only file.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { NativeHistoryItem, NativeHistoryPage } from "./history.ts";
import { fingerprint, historyPage, parse, type Row, SCAN_BYTES, SCAN_ROWS } from "./historyPage.ts";

interface Entry {
  readonly id: string;
  /** Null ends a linked session. A flat log omits this field. */
  readonly parent?: string | null;
  /** A link on an existing branch that cannot select a branch itself. */
  readonly ancestorOnly?: boolean;
  readonly items: ReadonlyArray<NativeHistoryItem>;
}

/** A flat log may need to reconcile multiple records of an item before
 * charging a page for it. Keep only projected rows from the bounded scan. */
export interface JsonlWindow {
  readonly rows: ReadonlyArray<{ item: NativeHistoryItem; end: number; scanned: number }>;
  readonly until: number;
  readonly before: number | undefined;
  readonly page: ReturnType<typeof historyPage>;
}

interface Transcript {
  readonly header?: (row: Row) => boolean;
  readonly entry: (row: Row, offset: number) => Entry | undefined;
  readonly window?: (scan: JsonlWindow) => NativeHistoryPage;
}

export const jsonlPage = async (
  path: string,
  before: string | undefined,
  transcript: Transcript,
): Promise<NativeHistoryPage> => {
  if (!NodePath.isAbsolute(path) || !path.endsWith(".jsonl")) throw new Error("Not a transcript");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
  const file = await NodeFSP.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Not a regular file");
    const read = async (start: number, length: number) => {
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(buffer, 0, length, start);
      if (bytesRead !== length) throw new Error("Transcript changed");
      return buffer;
    };
    let source = `${path}:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    if (transcript.header !== undefined) {
      const first = await read(0, Math.min(stat.size, 128 * 1024));
      const end = first.indexOf(10);
      const line = first.toString("utf8", 0, end === -1 ? first.length : end);
      const header = parse(line);
      if (header === undefined || !transcript.header(header)) throw new Error("Wrong session");
      source += fingerprint(line);
    }
    const page = historyPage(source, before);
    const until = page.position ?? stat.size;
    if (until > stat.size) throw new Error("Transcript changed");
    const start = Math.max(0, until - SCAN_BYTES);
    const bytes = await read(start, until - start);
    const rows: Array<JsonlWindow["rows"][number]> = [];
    let parent = transcript.window ? undefined : page.parent || undefined;
    const done = (before?: number) =>
      transcript.window
        ? transcript.window({ page, rows, until, before })
        : page.done(before, parent);
    let cursor = bytes.length;
    for (let scanned = 0; cursor > 0 && scanned < SCAN_ROWS; scanned++) {
      const end = bytes[cursor - 1] === 10 ? cursor - 1 : cursor;
      const pos = end === 0 ? 0 : bytes.lastIndexOf(10, end - 1) + 1;
      if (pos === 0 && start > 0) {
        if (cursor < bytes.length) break;
        page.warn("Older history unavailable before a large transcript entry");
        return page.done();
      }
      const row = parse(bytes.toString("utf8", pos, end));
      if (row === undefined && end > pos) page.warn();
      const entry = row === undefined ? undefined : transcript.entry(row, start + pos);
      if (
        entry !== undefined &&
        (parent === undefined ? !entry.ancestorOnly : parent === fingerprint(entry.id))
      ) {
        if (transcript.window) {
          for (const item of entry.items) rows.push({ item, end: start + cursor, scanned });
        } else if (!page.take(entry.items)) break;
        if (entry.parent === null) return done();
        parent = entry.parent === undefined ? undefined : fingerprint(entry.parent);
      }
      cursor = pos;
    }
    if (start + cursor > 0) return done(start + cursor);
    if (parent !== undefined) page.warn("Part of this conversation is unavailable");
    return done();
  } finally {
    await file.close();
  }
};
