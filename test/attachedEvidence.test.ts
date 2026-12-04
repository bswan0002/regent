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
import { piAttachedEvidence } from "../src/pi/evidence.ts";
import { tempStateDir } from "./harness.ts";

const SENT_AT = Date.parse("2026-12-03T10:00:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(SENT_AT + seconds * 1000));

const write = (dir: string, rows: ReadonlyArray<unknown>) => {
  const path = NodePath.join(dir, "session.jsonl");
  NodeFS.writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return path;
};

const delivery = (deliveryId: string, text: string, sentAt = SENT_AT) => ({
  deliveryId,
  text,
  sentAt,
});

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
          piAttachedEvidence(path, [
            delivery("delivery:a", "What codeword? Reply with just the codeword."),
            delivery("delivery:b", "Never shown."),
          ]),
        ).toEqual({ "delivery:a": "read", "delivery:b": "unread" });
      }).pipe(Effect.scoped),
  );

  it.effect("is lost when the session file is gone, and can't tell when it can't be read", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      expect(
        piAttachedEvidence(NodePath.join(dir, "gone.jsonl"), [delivery("delivery:a", "x")]),
      ).toEqual({ "delivery:a": "lost" });
      // A directory where the file should be reads as an error other than ENOENT.
      expect(piAttachedEvidence(dir, [delivery("delivery:a", "x")])).toBeUndefined();
    }).pipe(Effect.scoped),
  );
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
