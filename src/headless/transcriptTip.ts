/**
 * When a session's transcript last had a prompt: the tip the divergence check compares with
 * when regent last knew the session (amendment 5 of #1). That is when its Lease was released,
 * or, after a crash, when the last Daemon last recorded anything for the Thread: a process of
 * regent's that outlived its Daemon could still write tool output, but no new prompt, since
 * only regent prompts it. (One race remains: a prompt queued before the crash that the process
 * started after it. It raises a false alarm, never a missed one.)
 *
 * t3code reads a transcript's tail in the same way, 2 MB and then 32 MB, to find entries a
 * process did not write (`ClaudeAdapterV2.ts:1528-1567,14104-14160`, commit 73c1866). Deviation:
 * t3code anchors on the message uuids a warm process emitted, so it checks only before reusing
 * a live process. regent checks before every resume, when no process of its own is running, so
 * it anchors on time instead. Both Harnesses stamp each entry with an ISO `timestamp`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A synchronous read of a transcript's tail, run once before a resume.
import * as NodeFS from "node:fs";

const TAIL_BYTES = [2 * 1024 * 1024, 32 * 1024 * 1024];

/**
 * The newest entry's time, in epoch milliseconds, among those `isConversation` accepts (the
 * Driver passes its Harness's test for a prompt).
 * Undefined when the file cannot be read or has no such entry in its tail.
 */
export const transcriptTip = (
  path: string,
  isConversation: (entry: Record<string, unknown>) => boolean,
): number | undefined => {
  let handle: number | undefined;
  try {
    handle = NodeFS.openSync(path, "r");
    const size = NodeFS.fstatSync(handle).size;
    for (const maxBytes of TAIL_BYTES) {
      const start = Math.max(0, size - maxBytes);
      const buffer = Buffer.alloc(size - start);
      NodeFS.readSync(handle, buffer, 0, buffer.length, start);
      const lines = buffer.toString("utf8").split("\n");
      // A cut tail starts mid-line.
      if (start > 0) lines.shift();
      for (const line of lines.reverse()) {
        const at = entryTime(line, isConversation);
        if (at !== undefined) return at;
      }
      if (start === 0) return undefined;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) NodeFS.closeSync(handle);
  }
};

const entryTime = (
  line: string,
  isConversation: (entry: Record<string, unknown>) => boolean,
): number | undefined => {
  if (line.trim() === "") return undefined;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = entry as Record<string, unknown>;
  if (!isConversation(record) || typeof record["timestamp"] !== "string") return undefined;
  const at = Date.parse(record["timestamp"]);
  return Number.isNaN(at) ? undefined : at;
};
