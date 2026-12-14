/**
 * Headless pi's evidence for settling a sent delivery (#413, ADR-0017), against session files in
 * pi's own format (pi 1.8.0): a header, then rows, each with an ISO `timestamp`.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Writes real session files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { SentDelivery } from "../src/harness/HarnessDefinition.ts";
import { piEvidence as findings } from "../src/pi/evidence.ts";
import { tempStateDir } from "./harness.ts";
import { expandedSkill } from "./scriptedPi.ts";

const SENT_AT = Date.parse("2026-12-03T10:00:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(SENT_AT + seconds * 1000));

const header = [
  { type: "session", version: 3, id: "01a2", timestamp: at(-600), cwd: "/work" },
  { type: "model_change", id: "d27f", parentId: null, timestamp: at(-599), modelId: "m" },
];
const user = (seconds: number, text: string) => ({
  type: "message",
  id: `u${seconds}`,
  parentId: "d27f",
  timestamp: at(seconds),
  message: { role: "user", content: [{ type: "text", text }], timestamp: SENT_AT + seconds },
});
const assistant = (seconds: number, text: string) => ({
  type: "message",
  id: `a${seconds}`,
  parentId: `u${seconds - 1}`,
  timestamp: at(seconds),
  message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
});

const write = (dir: string, rows: ReadonlyArray<unknown>) => {
  const path = NodePath.join(dir, "session.jsonl");
  NodeFS.writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return path;
};

/** The verdicts alone. */
const piEvidence = (path: string, deliveries: ReadonlyArray<SentDelivery>) => {
  const found = findings(path, deliveries);
  return (
    found &&
    Object.fromEntries(
      Object.entries(found).map(([id, finding]) => [
        id,
        typeof finding === "string" ? finding : finding.verdict,
      ]),
    )
  );
};

const delivery = (deliveryId: string, text: string, sentAt = SENT_AT) => ({
  deliveryId,
  text,
  sentAt,
});

describe("Headless pi's settle evidence", () => {
  it.effect("is read when a user row after the send has the delivery's exact text", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        ...header,
        user(-300, "Earlier."),
        assistant(-299, "Done."),
        user(2, "Open a PR."),
        assistant(5, "Opening it."),
      ]);
      expect(piEvidence(path, [delivery("d1", "Open a PR.")])).toEqual({ d1: "read" });
    }).pipe(Effect.scoped),
  );

  it.effect("is unread when no user row follows the send, whatever else pi wrote", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        ...header,
        // The same text before the send is an earlier prompt, not this one.
        user(-300, "Open a PR."),
        assistant(-299, "Opened it."),
        { type: "custom", customType: "plannotator", data: {}, id: "c1", timestamp: at(3) },
      ]);
      // A row pi was still writing when it died.
      NodeFS.appendFileSync(path, `{"type":"message","timestamp":"${at(4)}","message":{"ro`);
      expect(piEvidence(path, [delivery("d1", "Open a PR.")])).toEqual({ d1: "unread" });
    }).pipe(Effect.scoped),
  );

  it.effect("does not count another delivery's row against one pi never read", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [...header, user(2, "First."), assistant(3, "Ok.")]);
      expect(
        piEvidence(path, [delivery("d1", "First."), delivery("d2", "Second.", SENT_AT + 1000)]),
      ).toEqual({ d1: "read", d2: "unread" });
    }).pipe(Effect.scoped),
  );

  it.effect("reads one row as one delivery, when two were sent with the same text", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [...header, user(2, "Again."), assistant(3, "Ok.")]);
      expect(
        piEvidence(path, [delivery("d1", "Again."), delivery("d2", "Again.", SENT_AT + 1000)]),
      ).toEqual({ d1: "read", d2: "unread" });
    }).pipe(Effect.scoped),
  );

  it.effect("is read when pi expanded the skill the delivery asked for (#900)", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        ...header,
        user(2, expandedSkill("review", "Read the diff.", "the docs")),
      ]);
      const asked = delivery("d1", "/skill:review the docs");
      expect(piEvidence(path, [asked])).toEqual({ d1: "read" });
      // The same skill with other arguments is not this delivery, and no proof against it.
      expect(piEvidence(path, [delivery("d1", "/skill:review the diff")])).toEqual({
        d1: "unknown",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is unknown when a user row after the send matches no delivery", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [...header, user(2, "Rewritten by an extension.")]);
      expect(piEvidence(path, [delivery("d1", "Open a PR.")])).toEqual({ d1: "unknown" });
      // The Driver saw pi take it, whatever the text became.
      expect(
        piEvidence(path, [{ ...delivery("d1", "Open a PR."), inputId: `pi:${SENT_AT + 2}` }]),
      ).toEqual({ d1: "read" });
    }).pipe(Effect.scoped),
  );

  it.effect("gives a row that could be either of two alike to neither", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const alike = [delivery("d1", "Again."), delivery("d2", "Again.")];
      const neither = { d1: "unknown", d2: "unknown" };
      // Sent in one millisecond.
      expect(piEvidence(write(dir, [...header, user(2, "Again.")]), alike)).toEqual(neither);
      // pi gave no creation time.
      const undated = (seconds: number) => ({
        ...user(seconds, "Again."),
        message: { role: "user", content: "Again." },
      });
      expect(piEvidence(write(dir, [...header, undated(2)]), alike)).toEqual(neither);
      expect(piEvidence(write(dir, [...header, undated(2), undated(3)]), alike)).toEqual({
        d1: "read",
        d2: "read",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("names the row it read, for Chat to pair after a restart", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [...header, user(2, "Again.")]);
      expect(findings(path, [delivery("d1", "Again.")])).toEqual({
        d1: { verdict: "read", inputId: `pi:${SENT_AT + 2}` },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("gives a row to the one of two alike that was sent when pi created it", () =>
    Effect.gen(function* () {
      // pi lost the first unread, and took the second.
      const path = write(yield* tempStateDir, [...header, user(2, "Again.")]);
      expect(
        piEvidence(path, [delivery("d1", "Again."), delivery("d2", "Again.", SENT_AT + 1)]),
      ).toEqual({ d1: "unread", d2: "read" });
    }).pipe(Effect.scoped),
  );

  it.effect("is lost when the session file is gone, and nothing when it can't be read", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      expect(piEvidence(NodePath.join(dir, "gone.jsonl"), [delivery("d1", "Hi.")])).toEqual({
        d1: "lost",
      });
      // A directory can't be read as a file: the settle tries again.
      expect(piEvidence(dir, [delivery("d1", "Hi.")])).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});
