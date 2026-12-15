/**
 * Attached pi's receipts for what regent sent it (#414, #909). The extension hands pi each
 * delivery as a `custom_message` naming it in `details.deliveryId`, which pi writes when a turn
 * takes it: read if that row is there, unread if not, lost if the session file is gone.
 *
 * Before each send, regent takes a checkpoint of the session file: its identity and length, and
 * the bytes just before its end. The receipt can only come after it, so the settle reads only the
 * rows written since. A checkpoint the file no longer bears out (the file was replaced, truncated,
 * or rewritten in place) or none at all (a delivery sent before checkpoints) reads the whole file,
 * in a worker thread, so a long session never blocks the daemon. A read never stops short of the
 * end of the file: a miss in part of it is not `unread`.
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

/**
 * The delivery ids of the regent rows in `text`, a run of whole JSONL lines, among `ids`. A line
 * cut short (one still being written, or one the read began inside) parses as nothing.
 * Self-contained: the worker runs its source.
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

/** What the worker does: reads the file from `start` to its end, if it is still the same file. */
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const receiptsIn = ${receiptsIn.toString()};
const { path, start, dev, ino, ids, messageType } = workerData;
let result;
try {
  const fd = fs.openSync(path, "r");
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (dev !== undefined && (String(stat.dev) !== dev || String(stat.ino) !== ino)) {
      result = { type: "unreadable" };
    } else {
      const buffer = Buffer.alloc(Math.max(0, Number(stat.size) - start));
      let read = 0;
      while (read < buffer.length) {
        const n = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
        if (n === 0) break;
        read += n;
      }
      result = { type: "found", ids: receiptsIn(buffer.subarray(0, read).toString("utf8"), ids, messageType) };
    }
  } finally {
    fs.closeSync(fd);
  }
} catch (error) {
  result = { type: error && error.code === "ENOENT" ? "lost" : "unreadable" };
}
parentPort.postMessage(result);
`;

type ScanResult =
  | { readonly type: "found"; readonly ids: ReadonlyArray<string> }
  | { readonly type: "lost" | "unreadable" };

/** Scans the file from `start` in a worker thread. */
const scanInWorker = (input: {
  readonly path: string;
  readonly start: number;
  readonly dev?: string;
  readonly ino?: string;
  readonly ids: ReadonlyArray<string>;
}): Promise<ScanResult> =>
  new Promise((resolve) => {
    let settled = false;
    const done = (result: ScanResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: { ...input, ids: [...input.ids], messageType: DELIVERY_MESSAGE_TYPE },
    });
    worker.once("message", (result: ScanResult) => done(result));
    worker.once("error", () => done({ type: "unreadable" }));
    worker.once("exit", () => done({ type: "unreadable" }));
  });

/** Where to start reading, and the file's length and identity then. */
interface Plan {
  readonly start: number;
  readonly size: number;
  readonly dev: string;
  readonly ino: string;
}

/**
 * The earliest byte every delivery's receipt must come after: its checkpoint's end when the file
 * still bears the checkpoint out, else the file's start.
 */
const planRead = (fd: number, deliveries: ReadonlyArray<SentDelivery>): Plan => {
  const stat = NodeFS.fstatSync(fd, { bigint: true });
  const size = Number(stat.size);
  const dev = String(stat.dev);
  const ino = String(stat.ino);
  const holds = (checkpoint: Checkpoint | undefined): checkpoint is Checkpoint => {
    if (checkpoint === undefined || checkpoint.offset > size) return false;
    // A file that did not exist yet holds only what came after.
    if (checkpoint.offset === 0) return true;
    if (checkpoint.dev !== dev || checkpoint.ino !== ino || checkpoint.tail === undefined) {
      return false;
    }
    const expected = Buffer.from(checkpoint.tail, "base64");
    const actual = Buffer.alloc(expected.length);
    NodeFS.readSync(fd, actual, 0, actual.length, checkpoint.offset - actual.length);
    return actual.equals(expected);
  };
  let start = size;
  for (const delivery of deliveries) {
    const checkpoint = parseCheckpoint(delivery.checkpoint);
    start = Math.min(start, holds(checkpoint) ? checkpoint.offset : 0);
    if (start === 0) break;
  }
  return { start, size, dev, ino };
};

/** The bytes from `start` to `size`, as whole lines: a line the read begins inside is dropped. */
const readLines = (fd: number, start: number, size: number): string => {
  const buffer = Buffer.alloc(size - start);
  let read = 0;
  while (read < buffer.length) {
    const n = NodeFS.readSync(fd, buffer, read, buffer.length - read, start + read);
    if (n === 0) break;
    read += n;
  }
  return buffer.subarray(0, read).toString("utf8");
};

/** Attached pi's verdicts, or undefined when the file can't be read now, for the settle to retry. */
export const piAttachedEvidence = async (
  sessionFile: string,
  deliveries: ReadonlyArray<SentDelivery>,
): Promise<Readonly<Record<string, DeliveryVerdict>> | undefined> => {
  const ids = deliveries.map((delivery) => delivery.deliveryId);
  const verdicts = (verdict: (id: string) => DeliveryVerdict) =>
    Object.fromEntries(ids.map((id) => [id, verdict(id)]));
  let fd: number;
  try {
    fd = NodeFS.openSync(sessionFile, "r");
  } catch (error) {
    return isMissing(error) ? verdicts(() => "lost") : undefined;
  }
  let scan: ScanResult;
  try {
    const plan = planRead(fd, deliveries);
    if (plan.size - plan.start <= MAIN_THREAD_READ_LIMIT) {
      scan = {
        type: "found",
        ids: receiptsIn(readLines(fd, plan.start, plan.size), ids, DELIVERY_MESSAGE_TYPE),
      };
    } else {
      NodeFS.closeSync(fd);
      fd = -1;
      scan = await scanInWorker({
        path: sessionFile,
        start: plan.start,
        ...(plan.start === 0 ? {} : { dev: plan.dev, ino: plan.ino }),
        ids,
      });
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== -1) NodeFS.closeSync(fd);
  }
  if (scan.type !== "found") return scan.type === "lost" ? verdicts(() => "lost") : undefined;
  const read = new Set(scan.ids);
  return verdicts((id) => (read.has(id) ? "read" : "unread"));
};
