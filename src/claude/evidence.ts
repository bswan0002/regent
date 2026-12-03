/**
 * Headless Claude's evidence for settling a sent delivery (ADR-0017), from its transcript. Each
 * prompt and steer goes with a `uuid` derived from its delivery id (`promptUuid.ts`), and Claude
 * writes that id into a row only once a turn takes the prompt (#407, proved live):
 * - read: a row names the id as a `user` row's `uuid`, in a merged row's `mergedSendUuids`, or as
 *   an absorbed steer's `queued_command` `source_uuid`;
 * - unread: the transcript is readable and no row names it. A prompt still queued when Claude
 *   died leaves only a `queue-operation` enqueue with no id, and a resume doesn't run it;
 * - unknown: only a row cut off mid-write names it;
 * - lost: the transcript is gone. The next start finds out whether the session had one.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A synchronous read of a transcript, once per settle.
import * as NodeFS from "node:fs";
import type { DeliveryVerdict, SentDelivery } from "../harness/HarnessDefinition.ts";
import { claudePromptUuid } from "./promptUuid.ts";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The prompt ids a row records Claude as having taken. */
const takenBy = (row: Record<string, unknown>): ReadonlyArray<unknown> => {
  const merged = row["mergedSendUuids"];
  const taken: Array<unknown> = Array.isArray(merged) ? [...merged] : [];
  if (row["type"] === "user") taken.push(row["uuid"]);
  const attachment = asRecord(row["attachment"]);
  if (row["type"] === "attachment" && attachment?.["type"] === "queued_command") {
    taken.push(attachment["source_uuid"]);
  }
  return taken;
};

/**
 * The verdicts, or undefined when the transcript can't be read now, for the settle to try again.
 * The id is the match, so neither the text nor the time of the send is.
 */
export const claudeEvidence = (
  transcriptPath: string,
  deliveries: ReadonlyArray<SentDelivery>,
): Readonly<Record<string, DeliveryVerdict>> | undefined => {
  let contents: string;
  try {
    contents = NodeFS.readFileSync(transcriptPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    return Object.fromEntries(deliveries.map((delivery) => [delivery.deliveryId, "lost"]));
  }
  const refs = new Map(
    deliveries.map((delivery) => [claudePromptUuid(delivery.deliveryId), delivery.deliveryId]),
  );
  const read = new Set<string>();
  const cut = new Set<string>();
  for (const line of contents.split("\n")) {
    // Most rows name none of the ids; only those are parsed.
    const named = [...refs.keys()].filter((ref) => line.includes(ref));
    if (named.length === 0) continue;
    let row: Record<string, unknown> | undefined;
    try {
      row = asRecord(JSON.parse(line));
    } catch {
      // A row still being written when Claude died.
      for (const ref of named) cut.add(ref);
      continue;
    }
    if (row === undefined) continue;
    for (const ref of takenBy(row)) {
      if (typeof ref === "string" && refs.has(ref)) read.add(ref);
    }
  }
  return Object.fromEntries(
    [...refs].map(([ref, deliveryId]): [string, DeliveryVerdict] => [
      deliveryId,
      read.has(ref) ? "read" : cut.has(ref) ? "unknown" : "unread",
    ]),
  );
};
