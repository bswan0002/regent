/**
 * Reading a transcript's tip for the divergence check (amendment 5 of #1), on Claude- and
 * pi-shaped files.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Writes real transcript files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { transcriptTip } from "../src/headless/transcriptTip.ts";
import { tempStateDir } from "./harness.ts";

const isClaudeConversation = (entry: Record<string, unknown>) =>
  entry["type"] === "user" || entry["type"] === "assistant";

const write = (dir: string, lines: ReadonlyArray<unknown>) => {
  const path = NodePath.join(dir, "session.jsonl");
  NodeFS.writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return path;
};

describe("transcriptTip", () => {
  it.effect("is the newest conversation entry's time, skipping metadata after it", () =>
    Effect.gen(function* () {
      const path = write(yield* tempStateDir, [
        { type: "user", timestamp: "2026-11-30T10:00:00.000Z" },
        { type: "assistant", timestamp: "2026-11-30T10:00:05.000Z" },
        { type: "last-prompt", timestamp: "2026-11-30T11:00:00.000Z" },
      ]);
      expect(transcriptTip(path, isClaudeConversation)).toBe(Date.parse("2026-11-30T10:00:05Z"));
    }).pipe(Effect.scoped),
  );

  it.effect("reads pi's message entries, and ignores a line still being written", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const path = write(dir, [
        { type: "session", timestamp: "2026-11-30T09:00:00.000Z" },
        { type: "message", timestamp: "2026-11-30T09:30:00.000Z" },
      ]);
      NodeFS.appendFileSync(path, '{"type":"message","timestamp":"2026-11-30T09:4');
      expect(transcriptTip(path, (entry) => entry["type"] === "message")).toBe(
        Date.parse("2026-11-30T09:30:00Z"),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("is undefined for a missing file or one with no conversation", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      expect(transcriptTip(NodePath.join(dir, "gone.jsonl"), isClaudeConversation)).toBeUndefined();
      const path = write(dir, [{ type: "summary", timestamp: "2026-11-30T09:00:00.000Z" }]);
      expect(transcriptTip(path, isClaudeConversation)).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});
