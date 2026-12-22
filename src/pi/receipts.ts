/**
 * Attached pi's receipts (#414, #909): pi writes a `custom_message` naming the delivery when a turn
 * takes it. Its row comes after the checkpoint taken before the send, so a settle reads from there
 * to the end, never less: a miss in part of the file is not `unread`. Without a checkpoint the
 * file still bears out, it reads the whole file, in a worker.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads a session file by byte range, once per send or settle.
import * as NodeFS from "node:fs";
// @effect-diagnostics nodeBuiltinImport:off -- The full scan runs off the daemon's main thread.
import * as NodeWorkerThreads from "node:worker_threads";
import type { DeliveryVerdict, SentDelivery } from "../harness/HarnessDefinition.ts";
import { DELIVERY_MESSAGE_TYPE } from "./evidence.ts";

/** How many bytes before the checkpoint's end must still match for the rows after it to be new. */
const TAIL_BYTES = 256;

/** Rows since a checkpoint past this many bytes are read in the worker, as a full scan is. */
export const MAIN_THREAD_READ_LIMIT = 1024 * 1024;

interface Checkpoint {
  /** The file's device and inode, as decimal strings; absent when there was no file yet. */
  readonly dev?: string;
  readonly ino?: string;
  /** The file's length when the delivery was sent. */
  readonly offset: number;
  /** Up to `TAIL_BYTES` bytes before `offset`, base64. */
  readonly tail?: string;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * The session file's checkpoint before a send, as the string regent stores with it, or undefined
 * when the file can't be read now: the delivery is then settled by a full scan.
 */
export const piSessionCheckpoint = (path: string): string | undefined => {
  let fd: number;
  try {
    fd = NodeFS.openSync(path, "r");
  } catch (error) {
    // pi writes the file only once the session's first answer comes; everything in it is new.
    return isMissing(error) ? JSON.stringify({ offset: 0 } satisfies Checkpoint) : undefined;
  }
  try {
    const stat = NodeFS.fstatSync(fd, { bigint: true });
    const offset = Number(stat.size);
    const tail = Buffer.alloc(Math.min(TAIL_BYTES, offset));
    NodeFS.readSync(fd, tail, 0, tail.length, offset - tail.length);
    return JSON.stringify({
      dev: String(stat.dev),
      ino: String(stat.ino),
      offset,
      tail: tail.toString("base64"),
    } satisfies Checkpoint);
  } catch {
    return undefined;
  } finally {
    NodeFS.closeSync(fd);
  }
};

const parseCheckpoint = (text: string | undefined): Checkpoint | undefined => {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as Partial<Checkpoint> | null;
    return typeof value?.offset === "number" && value.offset >= 0
      ? (value as Checkpoint)
      : undefined;
  } catch {
    return undefined;
  }
};

// The three functions below are self-contained: the worker runs their source.

/** The bytes from `start` to `end`, or undefined when the file ends before `end`. */
const readRange = (
  fs: typeof NodeFS,
  fd: number,
  start: number,
  end: number,
): Buffer | undefined => {
  const buffer = Buffer.alloc(Math.max(0, end - start));
  let read = 0;
  while (read < buffer.length) {
    const n = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
    if (n === 0) return undefined;
    read += n;
  }
  return buffer;
};

/** Whether the open file, of this length and identity, still bears `checkpoint` out. */
const holds = (
  fs: typeof NodeFS,
  fd: number,
  file: { readonly size: number; readonly dev: string; readonly ino: string },
  checkpoint: Checkpoint,
): boolean => {
  if (checkpoint.offset > file.size) return false;
  // A file that did not exist yet holds only what came after.
  if (checkpoint.offset === 0) return true;
  if (checkpoint.dev !== file.dev || checkpoint.ino !== file.ino || checkpoint.tail === undefined) {
    return false;
  }
  const expected = Buffer.from(checkpoint.tail, "base64");
  const actual = readRange(fs, fd, checkpoint.offset - expected.length, checkpoint.offset);
  return actual !== undefined && actual.equals(expected);
};

/**
 * The delivery ids of the regent rows in `text`, a run of whole JSONL lines, among `ids`. A line
 * cut short (one still being written, or one the read began inside) parses as nothing.
 */
const receiptsIn = (text: string, ids: ReadonlyArray<string>, messageType: string): string[] => {
  const asked = new Set(ids);
  const found: string[] = [];
  for (const line of text.split("\n")) {
    // Cheap before the parse: a receipt names its type.
    if (!line.includes('"custom_message"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const row = (entry ?? {}) as {
      readonly type?: unknown;
      readonly customType?: unknown;
      readonly details?: { readonly deliveryId?: unknown } | null;
    };
    const id = row.details?.deliveryId;
    if (
      row.type === "custom_message" &&
      row.customType === messageType &&
      typeof id === "string" &&
      asked.has(id)
    ) {
      found.push(id);
    }
  }
  return found;
};

type ScanResult =
  | { readonly type: "found"; readonly ids: ReadonlyArray<string> }
  | { readonly type: "lost" | "unreadable" };

/** The open file's length and identity. */
const fileOf = (fs: typeof NodeFS, fd: number) => {
  const stat = fs.fstatSync(fd, { bigint: true });
  return { size: Number(stat.size), dev: String(stat.dev), ino: String(stat.ino) };
};

/**
 * Where every receipt must come after: the earliest checkpoint, when the open file bears each one
 * out (`held`), else its start. With the file's length, to read to.
 */
const startOf = (
  fs: typeof NodeFS,
  fd: number,
  checkpoints: ReadonlyArray<Checkpoint | undefined | null>,
): { readonly start: number; readonly size: number; readonly held: boolean } => {
  const file = fileOf(fs, fd);
  let start = file.size;
  for (const checkpoint of checkpoints) {
    if (checkpoint == null || !holds(fs, fd, file, checkpoint)) {
      return { start: 0, size: file.size, held: false };
    }
    start = Math.min(start, checkpoint.offset);
  }
  return { start, size: file.size, held: true };
};

/** The receipts in the open file from `start` to `size`; a file cut while read can't tell yet. */
const scanRange = (
  fs: typeof NodeFS,
  fd: number,
  range: { readonly start: number; readonly size: number },
  ids: ReadonlyArray<string>,
  messageType: string,
): ScanResult => {
  const bytes = readRange(fs, fd, range.start, range.size);
  return bytes === undefined
    ? { type: "unreadable" }
    : { type: "found", ids: receiptsIn(bytes.toString("utf8"), ids, messageType) };
};

/** What the worker does: opens the file again, checks the checkpoints again, and reads. */
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const readRange = ${readRange.toString()};
const holds = ${holds.toString()};
const receiptsIn = ${receiptsIn.toString()};
const fileOf = ${fileOf.toString()};
const startOf = ${startOf.toString()};
const scanRange = ${scanRange.toString()};
const { path, checkpoints, ids, messageType } = workerData;
let result;
try {
  const fd = fs.openSync(path, "r");
  try {
    result = scanRange(fs, fd, startOf(fs, fd, checkpoints), ids, messageType);
  } finally {
    fs.closeSync(fd);
  }
} catch (error) {
  result = { type: error && error.code === "ENOENT" ? "lost" : "unreadable" };
}
parentPort.postMessage(result);
`;

const scanInWorker = (
  path: string,
  checkpoints: ReadonlyArray<Checkpoint | undefined>,
  ids: ReadonlyArray<string>,
): Promise<ScanResult> =>
  new Promise((resolve) => {
    let settled = false;
    const done = (result: ScanResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      resourceLimits: { maxYoungGenerationSizeMb: 1 },
      workerData: {
        path,
        checkpoints: checkpoints.map((checkpoint) => checkpoint ?? null),
        ids: [...ids],
        messageType: DELIVERY_MESSAGE_TYPE,
      },
    });
    worker.once("message", (result: ScanResult) => done(result));
    worker.once("error", () => done({ type: "unreadable" }));
    worker.once("exit", () => done({ type: "unreadable" }));
  });

/** Attached pi's verdicts, or undefined when the file can't be read now, for the settle to retry. */
export const piAttachedEvidence = async (
  sessionFile: string,
  deliveries: ReadonlyArray<SentDelivery>,
): Promise<Readonly<Record<string, DeliveryVerdict>> | undefined> => {
  const ids = deliveries.map((delivery) => delivery.deliveryId);
  const checkpoints = deliveries.map((delivery) => parseCheckpoint(delivery.checkpoint));
  const verdicts = (verdict: (id: string) => DeliveryVerdict) =>
    Object.fromEntries(ids.map((id) => [id, verdict(id)]));
  let scan: ScanResult | undefined;
  try {
    const fd = NodeFS.openSync(sessionFile, "r");
    try {
      const range = startOf(NodeFS, fd, checkpoints);
      if (range.held && range.size - range.start <= MAIN_THREAD_READ_LIMIT) {
        scan = scanRange(NodeFS, fd, range, ids, DELIVERY_MESSAGE_TYPE);
      }
    } finally {
      NodeFS.closeSync(fd);
    }
    // A full scan, or a long read since the checkpoints.
    scan ??= await scanInWorker(sessionFile, checkpoints, ids);
  } catch (error) {
    scan = { type: isMissing(error) ? "lost" : "unreadable" };
  }
  if (scan.type !== "found") return scan.type === "lost" ? verdicts(() => "lost") : undefined;
  const read = new Set(scan.ids);
  return verdicts((id) => (read.has(id) ? "read" : "unread"));
};
