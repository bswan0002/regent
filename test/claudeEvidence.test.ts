/**
 * Headless Claude's evidence for settling a sent delivery (#415, ADR-0017), against transcripts
 * in Claude Code's own format (2.1.334). The rows are trimmed copies of real ones, with the facts
 * #407 proved live: a prompt's `uuid` becomes its user row's `uuid`; prompts merged into one row
 * leave the others in `mergedSendUuids`; an absorbed steer leaves a `queued_command` attachment
 * with its `source_uuid`; a prompt still queued at death leaves only a `queue-operation` enqueue.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Writes real transcript files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { claudeEvidence } from "../src/claude/evidence.ts";
import { claudePromptUuid } from "../src/claude/promptUuid.ts";
import { tempStateDir } from "./harness.ts";

const SESSION = "74c34ec6-2e4a-47d6-ab8d-04dde98acda7";
const SENT_AT = Date.parse("2026-12-03T10:00:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(SENT_AT + seconds * 1000));

const common = {
  isSidechain: false,
  userType: "external",
  entrypoint: "sdk-ts",
  sessionId: SESSION,
  version: "2.1.334",
};
const user = (uuid: string, seconds: number, content: string, extra: object = {}) => ({
  parentUuid: "65e3c027-42cb-4404-bf7f-0c5e13070fe5",
  ...common,
  promptId: "e1ae970a-d4c9-43af-813e-268f3702632a",
  type: "user",
  message: { role: "user", content },
  uuid,
  timestamp: at(seconds),
  permissionMode: "auto",
  promptSource: "sdk",
  turnOrigin: "sdk",
  ...extra,
});
const assistant = (seconds: number, text: string) => ({
  parentUuid: "d4d4e91f-e5f5-4d8a-aa02-d85ed592be14",
  ...common,
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }] },
  uuid: `a0000000-0000-4000-8000-${String(seconds).padStart(12, "0")}`,
  timestamp: at(seconds),
});
const enqueue = (seconds: number) => ({
  type: "queue-operation",
  operation: "enqueue",
  timestamp: at(seconds),
  sessionId: SESSION,
  content: "Reply with exactly: QUEUED",
});
const steered = (sourceUuid: string, seconds: number) => ({
  parentUuid: "5151e295-10ce-410e-aa3d-10253fda52f8",
  ...common,
  attachment: {
    type: "queued_command",
    prompt: "Also say STEERED.",
    source_uuid: sourceUuid,
    commandMode: "prompt",
    timestamp: at(seconds),
    hostsOwnTurn: true,
  },
  type: "attachment",
  uuid: "8f75bc0d-2142-421f-9a7f-58c11b47e4fb",
  timestamp: at(seconds),
});

const write = (dir: string, rows: ReadonlyArray<unknown>) => {
  const path = NodePath.join(dir, `${SESSION}.jsonl`);
  NodeFS.writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return path;
};

const delivery = (deliveryId: string, text = "Open a PR.") => ({
  deliveryId,
  text,
  sentAt: SENT_AT,
});
const uuidOf = claudePromptUuid;

describe("Headless Claude's settle evidence", () => {
  it.effect("is read when a user row's uuid is the one derived from the delivery", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        user("d4d4e91f-e5f5-4d8a-aa02-d85ed592be14", -300, "Earlier."),
        assistant(-299, "Done."),
        // Claude may rewrite the text, as a slash command's expansion does: the id is the match.
        user(uuidOf("d1"), 2, "Open a PR, expanded."),
        assistant(5, "Opening it."),
      ]);
      expect(claudeEvidence(path, [delivery("d1")])).toEqual({ d1: "read" });
    }).pipe(Effect.scoped),
  );

  it.effect("reads every prompt merged into one user row, by its uuid or mergedSendUuids", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        user(uuidOf("d0"), -10, "Hold the turn."),
        assistant(-5, "Holding."),
        user(uuidOf("d3"), 20, "B\nC\nD", { mergedSendUuids: [uuidOf("d1"), uuidOf("d2")] }),
        assistant(25, "B C D."),
      ]);
      expect(claudeEvidence(path, [delivery("d1"), delivery("d2"), delivery("d3")])).toEqual({
        d1: "read",
        d2: "read",
        d3: "read",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reads a steer absorbed mid-turn by its queued_command's source_uuid", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        user(uuidOf("d0"), -10, "Run the long job."),
        enqueue(2),
        steered(uuidOf("d1"), 4),
        assistant(6, "STEERED."),
      ]);
      expect(claudeEvidence(path, [delivery("d1", "Also say STEERED.")])).toEqual({ d1: "read" });
    }).pipe(Effect.scoped),
  );

  it.effect("is unread when no row has the id: a prompt still queued leaves only its enqueue", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        user(uuidOf("d0"), -10, "Run the long job."),
        // Same text as the delivery, under another id: Claude matched none of it.
        user("d4d4e91f-e5f5-4d8a-aa02-d85ed592be14", -300, "Open a PR."),
        enqueue(2),
      ]);
      // A row Claude was still writing when it died, with no id in it yet.
      NodeFS.appendFileSync(path, `{"parentUuid":"${uuidOf("d0")}","type":"assistant","mess`);
      expect(claudeEvidence(path, [delivery("d0"), delivery("d1")])).toEqual({
        d0: "read",
        d1: "unread",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("can't tell from a row cut off mid-write that names the id", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [user(uuidOf("d0"), -10, "First.")]);
      NodeFS.appendFileSync(
        path,
        `{"type":"user","message":{"role":"user"},"uuid":"${uuidOf("d1")}`,
      );
      expect(claudeEvidence(path, [delivery("d1")])).toEqual({ d1: "unknown" });
    }).pipe(Effect.scoped),
  );

  it.effect("is lost when the transcript is gone, and fails to read one it can't open", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      expect(claudeEvidence(NodePath.join(dir, "gone.jsonl"), [delivery("d1")])).toEqual({
        d1: "lost",
      });
      // A directory where the transcript should be: there, but not readable now.
      const blocked = NodePath.join(dir, "blocked.jsonl");
      NodeFS.mkdirSync(blocked);
      expect(claudeEvidence(blocked, [delivery("d1")])).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});
