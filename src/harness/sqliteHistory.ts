/** As t3code AgentSessionScanner.ts (73c1866), use a short-lived read-only
 * connection. Never ask a server to resume, migrate or index the session. */
// @effect-diagnostics nodeBuiltinImport:off -- A native SQLite snapshot, including a live WAL.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import type { NativeHistoryItem, NativeHistoryPage } from "./history.ts";
import { historyPage, parse, type Row, SCAN_BYTES, SCAN_ROWS } from "./historyPage.ts";

export const readDatabase = <A>(
  path: string,
  read: (db: NodeSqlite.DatabaseSync, source: string) => A,
): A => {
  const stat = NodeFS.lstatSync(path);
  if (!stat.isFile()) throw new Error("Not a history database");
  const wal = () => NodeFS.existsSync(`${path}-wal`);
  const live = wal();
  if (live && !NodeFS.existsSync(`${path}-shm`)) throw new Error("Missing WAL index");
  // Even readOnly opens can create -wal and -shm files. With no WAL, read
  // the main file alone and discard the page if a writer arrived meanwhile.
  const uri = NodeURL.pathToFileURL(path);
  if (!live) uri.search = "immutable=1";
  const db = new NodeSqlite.DatabaseSync(uri.href, { readOnly: true, timeout: 5 });
  try {
    db.exec("PRAGMA trusted_schema = OFF; BEGIN");
    const value = read(db, `${path}:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`);
    if (
      !live &&
      (wal() ||
        NodeFS.existsSync(`${path}-journal`) ||
        NodeFS.statSync(path).mtimeMs !== stat.mtimeMs)
    ) {
      throw new Error("Database changed");
    }
    return value;
  } finally {
    db.close();
  }
};

/** The queries seek by (session, ordinal) and bound individual fields in SQL.
 * Count nested rows, such as OpenCode's assistant parts, against the same budget. */
export const sqlitePage = (
  db: NodeSqlite.DatabaseSync,
  source: string,
  session: string,
  before: string | undefined,
  query: string,
  project: (
    row: Row,
    decode: (json: unknown) => Row | undefined | false,
  ) => ReadonlyArray<NativeHistoryItem>,
): NativeHistoryPage | undefined => {
  const page = historyPage(`${source}:${session}`, before);
  let cursor: number | undefined;
  let bytes = 0;
  let rows = 0;
  const exhausted = () => bytes > SCAN_BYTES || rows > SCAN_ROWS;
  const decode = (json: unknown): Row | undefined | false => {
    rows++;
    bytes += typeof json === "string" ? Buffer.byteLength(json) : 0;
    if (exhausted()) return false;
    const data = parse(json);
    if (data === undefined) page.warn();
    return data;
  };

  const statement = db.prepare(query);
  for (const row of statement.iterate(
    session,
    page.position ?? Number.MAX_SAFE_INTEGER,
    SCAN_ROWS + 1,
  )) {
    const position = row.position;
    if (typeof position !== "number" || !Number.isSafeInteger(position) || position < 0)
      throw new Error("Invalid position");
    const items = project(row, decode);
    if ((exhausted() && cursor !== undefined) || !page.take(items)) return page.done(cursor);
    if (exhausted()) {
      page.warn();
      return page.done(position);
    }
    cursor = position;
  }
  return cursor === undefined ? undefined : page.done();
};
