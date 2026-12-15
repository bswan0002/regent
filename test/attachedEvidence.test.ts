/**
 * The attached readers that settle what a TUI was handed at a detach (#414, ADR-0017), against
 * session files in each harness's own format. The rows are real ones (pi 1.8.0's session file,
 * Claude Code 2.1.335's transcript), cut down to the fields that matter and given fixed times.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Writes real session files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { claudeAttachedEvidence } from "../src/claude/attachedEvidence.ts";
import {
  MAIN_THREAD_READ_LIMIT,
  piAttachedEvidence,
  piSessionCheckpoint,
} from "../src/pi/receipts.ts";
import { tempStateDir } from "./harness.ts";

const SENT_AT = Date.parse("2026-12-03T10:00:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(SENT_AT + seconds * 1000));

const write = (dir: string, rows: ReadonlyArray<unknown>) => {
  const path = NodePath.join(dir, "session.jsonl");
  NodeFS.writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return path;
};

const delivery = (deliveryId: string, text: string, sentAt = SENT_AT, checkpoint?: string) => ({
  deliveryId,
  text,
  sentAt,
  ...(checkpoint === undefined ? {} : { checkpoint }),
});

const line = (row: unknown) => JSON.stringify(row) + "\n";

describe("Attached pi's settle evidence", () => {
  const header = [
    { type: "session", version: 3, id: "01a2", timestamp: at(-600), cwd: "/work" },
    { type: "model_change", id: "d8cd", parentId: null, timestamp: at(-599), modelId: "m" },
  ];
  /** The row pi writes for the extension's `sendMessage` once a turn takes it. */
  const regentMessage = (seconds: number, deliveryId: string, content: string) => ({
    type: "custom_message",
    customType: "regent",
    content,
    display: true,
    details: { deliveryId },
    id: `c${seconds}`,
    parentId: "d8cd",
    timestamp: at(seconds),
  });

  it.effect(
    "is read when a regent custom_message names the delivery, and unread when none does",
    () =>
      Effect.gen(function* () {
        const path = write(yield* tempStateDir, [
          ...header,
          regentMessage(2, "delivery:a", "What codeword? Reply with just the codeword."),
          {
            type: "message",
            id: "a3",
            parentId: "c2",
            timestamp: at(3),
            message: { role: "assistant", content: [{ type: "text", text: "OTTER-3" }] },
          },
          // The user typed one of their own.
          {
            type: "message",
            id: "u4",
            parentId: "a3",
            timestamp: at(4),
            message: { role: "user", content: [{ type: "text", text: "Never shown." }] },
          },
          // The context reminder is a regent row that is no delivery.
          { ...regentMessage(5, "", "Reminder."), customType: "regent-context", details: {} },
        ]);
        expect(
          yield* Effect.promise(() =>
            piAttachedEvidence(path, [
              delivery("delivery:a", "What codeword? Reply with just the codeword."),
              delivery("delivery:b", "Never shown."),
            ]),
          ),
        ).toEqual({ "delivery:a": "read", "delivery:b": "unread" });
      }).pipe(Effect.scoped),
  );

  it.effect("is lost when the session file is gone, and can't tell when it can't be read", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      expect(
        yield* Effect.promise(() =>
          piAttachedEvidence(NodePath.join(dir, "gone.jsonl"), [delivery("delivery:a", "x")]),
        ),
      ).toEqual({ "delivery:a": "lost" });
      // A directory where the file should be reads as an error other than ENOENT.
      expect(
        yield* Effect.promise(() => piAttachedEvidence(dir, [delivery("delivery:a", "x")])),
      ).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  describe("from the checkpoint taken before each send (#909)", () => {
    /** Rows pi wrote before the send: `bytes` of them, none a receipt. */
    const history = (bytes: number) => {
      const rows: Array<string> = header.map(line);
      let size = rows.join("").length;
      for (let index = 0; size < bytes; index++) {
        const row = line({
          type: "message",
          id: `m${index}`,
          parentId: "d8cd",
          timestamp: at(-500),
          message: { role: "assistant", content: [{ type: "text", text: "x".repeat(4000) }] },
        });
        rows.push(row);
        size += row.length;
      }
      return rows.join("");
    };
    const sessionIn = (dir: string, contents: string) => {
      const path = NodePath.join(dir, "session.jsonl");
      NodeFS.writeFileSync(path, contents);
      return path;
    };
    const receipt = (deliveryId: string) => line(regentMessage(2, deliveryId, "Hello."));
    const settle = (path: string, deliveries: Parameters<typeof piAttachedEvidence>[1]) =>
      Effect.promise(() => piAttachedEvidence(path, deliveries));

    it.effect("reads only what pi wrote after the send", () =>
      Effect.gen(function* () {
        // A receipt before the checkpoint can't be this send's: only the rows after it are read.
        const path = sessionIn(yield* tempStateDir, history(4096) + receipt("delivery:a"));
        const checkpoint = piSessionCheckpoint(path)!;
        expect(
          yield* settle(path, [delivery("delivery:a", "Hello.", SENT_AT, checkpoint)]),
        ).toEqual({ "delivery:a": "unread" });
        NodeFS.appendFileSync(path, receipt("delivery:b"));
        expect(
          yield* settle(path, [
            delivery("delivery:a", "Hello.", SENT_AT, checkpoint),
            delivery("delivery:b", "Hello.", SENT_AT, checkpoint),
          ]),
        ).toEqual({ "delivery:a": "unread", "delivery:b": "read" });
      }).pipe(Effect.scoped),
    );

    it.effect("finds a receipt after the checkpoint in a large session file", () =>
      Effect.gen(function* () {
        const path = sessionIn(yield* tempStateDir, history(3 * MAIN_THREAD_READ_LIMIT));
        const checkpoint = piSessionCheckpoint(path)!;
        NodeFS.appendFileSync(path, receipt("delivery:a"));
        expect(
          yield* settle(path, [
            delivery("delivery:a", "Hello.", SENT_AT, checkpoint),
            delivery("delivery:b", "Hello.", SENT_AT, checkpoint),
          ]),
        ).toEqual({ "delivery:a": "read", "delivery:b": "unread" });
      }).pipe(Effect.scoped),
    );

    it.effect(
      "finds an old receipt far from the end, after a restart, however much came after it",
      () =>
        Effect.gen(function* () {
          const path = sessionIn(yield* tempStateDir, history(4096));
          const checkpoint = piSessionCheckpoint(path)!;
          // The session ran on long after it took the delivery: past what the main thread reads.
          NodeFS.appendFileSync(
            path,
            receipt("delivery:a") +
              history(2 * MAIN_THREAD_READ_LIMIT).slice(header.map(line).join("").length),
          );
          expect(
            yield* settle(path, [
              delivery("delivery:a", "Hello.", SENT_AT, checkpoint),
              delivery("delivery:b", "Hello.", SENT_AT, checkpoint),
            ]),
          ).toEqual({ "delivery:a": "read", "delivery:b": "unread" });
        }).pipe(Effect.scoped),
    );

    it.effect("reads a delivery sent before checkpoints from the whole file", () =>
      Effect.gen(function* () {
        // Both the main thread's read and the worker's.
        for (const bytes of [4096, 2 * MAIN_THREAD_READ_LIMIT]) {
          const path = sessionIn(yield* tempStateDir, receipt("delivery:a") + history(bytes));
          expect(
            yield* settle(path, [
              delivery("delivery:a", "Hello."),
              delivery("delivery:b", "Hello.", SENT_AT, "not a checkpoint"),
            ]),
          ).toEqual({ "delivery:a": "read", "delivery:b": "unread" });
        }
      }).pipe(Effect.scoped),
    );

    it.effect("skips a row cut short at either end of what it reads", () =>
      Effect.gen(function* () {
        // The send came while pi was still writing a row.
        const whole = receipt("delivery:early");
        const path = sessionIn(yield* tempStateDir, history(4096) + whole.slice(0, 40));
        const checkpoint = piSessionCheckpoint(path)!;
        NodeFS.appendFileSync(path, whole.slice(40) + receipt("delivery:a"));
        // And pi is still writing this one when the settle reads.
        NodeFS.appendFileSync(path, receipt("delivery:b").slice(0, 60));
        expect(
          yield* settle(path, [
            delivery("delivery:early", "Hello.", SENT_AT, checkpoint),
            delivery("delivery:a", "Hello.", SENT_AT, checkpoint),
            delivery("delivery:b", "Hello.", SENT_AT, checkpoint),
          ]),
        ).toEqual({ "delivery:early": "unread", "delivery:a": "read", "delivery:b": "unread" });
      }).pipe(Effect.scoped),
    );

    it.effect("reads a file the checkpoint no longer holds for from its start", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const read = (path: string, checkpoint: string) =>
          settle(path, [delivery("delivery:a", "Hello.", SENT_AT, checkpoint)]);

        // Replaced: a new file at the path, longer than the old, with the receipt before the
        // old checkpoint's end.
        const replaced = sessionIn(dir, history(4096));
        const before = piSessionCheckpoint(replaced)!;
        const next = NodePath.join(dir, "next.jsonl");
        NodeFS.writeFileSync(next, receipt("delivery:a") + history(8192));
        NodeFS.renameSync(next, replaced);
        expect(yield* read(replaced, before)).toEqual({ "delivery:a": "read" });

        // Truncated, then written again shorter.
        const truncated = sessionIn(dir, history(8192));
        const longer = piSessionCheckpoint(truncated)!;
        NodeFS.writeFileSync(truncated, receipt("delivery:a"));
        expect(yield* read(truncated, longer)).toEqual({ "delivery:a": "read" });

        // Rewritten in place, as long as before or longer: the bytes before the checkpoint changed.
        const rewritten = sessionIn(dir, history(4096));
        const same = piSessionCheckpoint(rewritten)!;
        NodeFS.writeFileSync(rewritten, receipt("delivery:a") + history(4096));
        expect(yield* read(rewritten, same)).toEqual({ "delivery:a": "read" });
      }).pipe(Effect.scoped),
    );

    it.effect("reads from the start when any delivery's checkpoint no longer holds", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const path = sessionIn(dir, history(8192));
        const old = piSessionCheckpoint(path)!;
        // The file was replaced after the first send, with its receipt early in the new one.
        const next = NodePath.join(dir, "next.jsonl");
        NodeFS.writeFileSync(next, receipt("delivery:a") + history(16384));
        NodeFS.renameSync(next, path);
        const current = piSessionCheckpoint(path)!;
        expect(
          yield* settle(path, [
            delivery("delivery:a", "Hello.", SENT_AT, old),
            delivery("delivery:b", "Hello.", SENT_AT, current),
          ]),
        ).toEqual({ "delivery:a": "read", "delivery:b": "unread" });
      }).pipe(Effect.scoped),
    );

    it.effect("reads all of a file pi had not written yet at the send", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const path = NodePath.join(dir, "session.jsonl");
        const checkpoint = piSessionCheckpoint(path)!;
        NodeFS.writeFileSync(path, history(4096) + receipt("delivery:a"));
        expect(
          yield* settle(path, [delivery("delivery:a", "Hello.", SENT_AT, checkpoint)]),
        ).toEqual({ "delivery:a": "read" });
        NodeFS.rmSync(path);
        expect(
          yield* settle(path, [delivery("delivery:a", "Hello.", SENT_AT, checkpoint)]),
        ).toEqual({ "delivery:a": "lost" });
      }).pipe(Effect.scoped),
    );
  });
});

describe("Attached Claude's settle evidence", () => {
  const sessionId = "40c1181f-351b-4e7b-84e9-21019a4bc96d";
  /** A channel prompt that started a turn: Claude Code's `user` row. */
  const channelRow = (seconds: number, deliveryId: string, text: string) => ({
    parentUuid: "594c6b3e-27c4-4970-ae76-40fae9ae8d99",
    isSidechain: false,
    promptId: "5b2963c0-96b5-4214-9084-a7037853140c",
    type: "user",
    message: {
      role: "user",
      content: `<channel source="plugin:regent:regent" delivery_id="${deliveryId}">\n${text}\n</channel>`,
    },
    isMeta: true,
    uuid: "93f93580-047e-4964-b453-c074bd1db263",
    timestamp: at(seconds),
    origin: { kind: "channel", server: "plugin:regent:regent" },
    promptSource: "system",
    turnOrigin: "peer",
    sessionId,
  });
  /** A channel Message Claude Code absorbed into the running turn. */
  const absorbedRow = (seconds: number, deliveryId: string, text: string) => ({
    parentUuid: "6d218841-23e9-4c01-ac37-79ae48ed96cb",
    isSidechain: false,
    attachment: {
      type: "queued_command",
      prompt: `<channel source="plugin:regent:regent" delivery_id="${deliveryId}">\n${text}\n</channel>`,
      source_uuid: "421917fe-9596-419c-a023-26b8deb3eb0a",
      commandMode: "prompt",
      origin: { kind: "channel", server: "plugin:regent:regent" },
      isMeta: true,
    },
    type: "attachment",
    uuid: "42b0cfd5-51c3-4e86-b386-d95a6e2ce480",
    timestamp: at(seconds),
    sessionId,
  });
  const typedRow = (seconds: number, text: string) => ({
    type: "user",
    message: { role: "user", content: text },
    uuid: "9d4e2de7-48d9-4062-8bda-b13529317dc1",
    timestamp: at(seconds),
    origin: { kind: "human" },
    promptSource: "typed",
    turnOrigin: "human",
    sessionId,
  });
  /** What Claude Code leaves of a prompt still queued when it exits. */
  const enqueued = (seconds: number, text: string) => ({
    type: "queue-operation",
    operation: "enqueue",
    timestamp: at(seconds),
    sessionId,
    content: text,
  });

  it.effect("is read when a channel row or an absorbed one after the send holds the text", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        typedRow(-10, "Earlier."),
        channelRow(2, "delivery:a", "Reply with just: pong"),
        absorbedRow(5, "delivery:b", "[regent: from human]\nAlso say STEERED."),
      ]);
      expect(
        claudeAttachedEvidence(path, [
          delivery("delivery:a", "Reply with just: pong"),
          delivery("delivery:b", "[regent: from human]\nAlso say STEERED."),
        ]),
      ).toEqual({ "delivery:a": "read", "delivery:b": "read" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "is read when the channel wrapper names the delivery, though Claude changed the text",
    () =>
      Effect.gen(function* () {
        const path = write(yield* tempStateDir, [
          channelRow(2, "delivery:a&amp;1", "Reply with just: pong (as Claude Code rewrote it)"),
        ]);
        expect(
          claudeAttachedEvidence(path, [
            delivery("delivery:a&1", "Reply with just: pong"),
            delivery("delivery:b", "Reply with just: ping"),
          ]),
        ).toEqual({ "delivery:a&1": "read", "delivery:b": "unread" });
      }).pipe(Effect.scoped),
  );

  it.effect("is unread when only the user's rows, an earlier send, or a queue entry hold it", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        // The same text sent before is an earlier delivery's.
        channelRow(-30, "delivery:old", "Reply with just: pong"),
        typedRow(2, "Something of my own."),
        enqueued(3, "Reply with just: pong"),
      ]);
      expect(
        claudeAttachedEvidence(path, [delivery("delivery:a", "Reply with just: pong")]),
      ).toEqual({ "delivery:a": "unread" });
    }).pipe(Effect.scoped),
  );

  it.effect("is read from a queue entry while the TUI still runs, which holds it (#560)", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        typedRow(2, "Something of my own."),
        enqueued(3, "Reply with just: pong"),
      ]);
      expect(
        claudeAttachedEvidence(
          path,
          [delivery("delivery:a", "Reply with just: pong"), delivery("delivery:b", "ping")],
          { live: true },
        ),
      ).toEqual({ "delivery:a": "read", "delivery:b": "unread" });
    }).pipe(Effect.scoped),
  );

  it.effect("is lost when the transcript is gone, and can't tell when it can't be read", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      expect(
        claudeAttachedEvidence(NodePath.join(dir, "gone.jsonl"), [delivery("delivery:a", "x")]),
      ).toEqual({ "delivery:a": "lost" });
      expect(claudeAttachedEvidence(dir, [delivery("delivery:a", "x")])).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});
