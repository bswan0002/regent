/** Synthetic Claude Code sessions checked against the Agent SDK's getSessionMessages. */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Actual JSONL records in a disposable config directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { claudePromptUuid } from "../src/claude/promptUuid.ts";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import { tempStateDir } from "./harness.ts";

const sessionId = "transcript";
const row = (
  uuid: string,
  parentUuid: string | null,
  type: string,
  content?: unknown,
  extra = {},
) => ({
  uuid,
  parentUuid,
  sessionId,
  type,
  timestamp: "2026-11-12T01:23:45.600Z",
  isSidechain: false,
  message: { role: type, content },
  ...extra,
});
const queue = (uuid: string, parentUuid: string, prompt: unknown, extra = {}) =>
  row(uuid, parentUuid, "attachment", undefined, {
    attachment: { type: "queued_command", origin: { kind: "human" }, prompt, ...extra },
  });
const session = Effect.gen(function* () {
  const cwd = yield* tempStateDir;
  const env = { CLAUDE_CONFIG_DIR: cwd };
  const path = claudeTranscriptPath(env, cwd, sessionId);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  return {
    write: (entries: readonly unknown[]) =>
      NodeFS.writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n"),
    read: (before?: string) => CLAUDE_HARNESS.history!({ cwd, env, sessionRef: sessionId }, before),
  };
});
const branch = [
  row("start", null, "user", "Typed"),
  row("discarded", "start", "assistant", "Discarded"),
  row("answer", "start", "assistant", "Keep"),
];

describe("Claude Code Chat history", () => {
  it.effect("a teammate, progress or fork briefing cannot revive a discarded branch", () =>
    Effect.gen(function* () {
      const { write, read } = yield* session;
      for (const tail of [
        row("member", "start", "assistant", "Teammate", { teamName: "inner" }),
        row("event", "discarded", "progress"),
        row("fork", "discarded", "attachment", undefined, {
          attachment: { type: "fork_briefing" },
        }),
        row("orphan", null, "system", undefined, { subtype: "local_command" }),
      ]) {
        write([...branch, tail]);
        const page = yield* read();
        expect(page.items.map((item) => item.text)).toEqual(["Typed", "Keep"]);
        expect(page.warning).toBeUndefined();
      }
    }),
  );

  it.effect("follows a link through hidden ancestors across a page boundary", () =>
    Effect.gen(function* () {
      const { write, read } = yield* session;
      const updates = Array.from({ length: 512 }, (_, index) =>
        row("p" + index, index === 0 ? "answer" : "p" + (index - 1), "progress"),
      );
      write([
        ...branch,
        ...updates,
        row("fork", "p511", "attachment", undefined, { attachment: { type: "fork_briefing" } }),
        row("final", "fork", "assistant", "After"),
      ]);
      const page = yield* read();
      expect(page.items.map((item) => item.text)).toEqual(["After"]);
      expect(page.before).toBeDefined();
      const older = yield* read(page.before);
      expect(older.items.map((item) => item.text)).toEqual(["Typed", "Keep"]);
      expect(older.warning).toBeUndefined();
      expect(older.before).toBeUndefined();
    }),
  );

  it.effect(
    "keeps human queues and visible block identities without private tools, metadata or forwarded prompts",
    () =>
      Effect.gen(function* () {
        const { write, read } = yield* session;
        write([
          ...branch,
          row(
            "steps",
            "answer",
            "assistant",
            [
              { type: "tool_use", id: "hidden", name: "InternalOnly", input: {} },
              { type: "text", text: "Ready" },
              { type: "tool_use", id: "shown", name: "Read", input: { file: "private" } },
            ],
            { hostHiddenToolUseIds: ["hidden"] },
          ),
          queue("meta", "steps", "private", { isMeta: true }),
          queue("relay", "meta", "private", { forwardedIntent: { lineage: ["internal"] } }),
          queue("channel", "relay", "private", { origin: { kind: "channel" } }),
          queue("queued", "channel", "Queued"),
          queue("rich", "queued", [
            { type: "text", text: "Also queued" },
            { type: "image", source: { data: "private" } },
          ]),
        ]);
        const page = yield* read();
        expect(page.items.map((item) => [item.id, item.text])).toEqual([
          ["start", "Typed"],
          ["answer", "Keep"],
          ["steps:1", "Ready"],
          ["steps:2", "Read"],
          ["queued", "Queued"],
          ["rich", "Also queued"],
        ]);
        expect(JSON.stringify(page)).not.toContain("private");
      }),
  );

  it.effect("avoids repeating Regent deliveries or presenting system output as human input", () =>
    Effect.gen(function* () {
      const { write, read } = yield* session;
      const placeholder = [{ type: "text", text: "No response requested." }];
      write([
        ...branch,
        row("peer", "answer", "user", "forwarded", { origin: { kind: "peer" } }),
        queue("push", "peer", "steered", { source_uuid: claudePromptUuid("steer") }),
        queue("system", "push", "<system-reminder>private</system-reminder>"),
        row("automatic", "system", "assistant", placeholder, { closesQuietTurn: true }),
        row("answer2", "automatic", "assistant", placeholder),
      ]);
      const page = yield* read();
      expect(page.items.map((item) => item.id)).toEqual(["start", "answer", "answer2:0"]);
    }),
  );

  it.effect("names the human only where Claude Code recorded one", () =>
    Effect.gen(function* () {
      const { write, read } = yield* session;
      const human = { origin: { kind: "human" }, turnOrigin: "human" };
      write([
        row("typed", null, "user", "Typed", { ...human, promptSource: "typed" }),
        row("command", "typed", "user", "<command-message>loop</command-message>", human),
        queue("queued", "command", "Typed mid-turn"),
        // Claude Code's own rows in a person's turn, and a schedule's, name no origin.
        row("shell", "queued", "user", "<bash-stdout>ok</bash-stdout>", { turnOrigin: "human" }),
        row("loop", "shell", "user", "Check the build", { turnOrigin: "scheduled" }),
        row("old", "loop", "user", "No origin recorded"),
        row("keyed", "old", "user", "Typed", { turnOrigin: "human", promptSource: "typed" }),
        row("peer", "keyed", "user", "From an agent", { origin: { kind: "peer" } }),
        row("goal", "peer", "user", "Go on", { origin: { kind: "auto-continuation" } }),
      ]);
      expect((yield* read()).items.map((item) => [item.id, item.author])).toEqual([
        ["typed", "human"],
        ["command", "human"],
        ["queued", "human"],
        ["shell", undefined],
        ["old", undefined],
        ["keyed", "human"],
      ]);
    }),
  );

  it.effect(
    "a queued copy uses its original human prompt id, on either side of a page boundary",
    () =>
      Effect.gen(function* () {
        const { write, read } = yield* session;
        const queued = queue("echo", "answer", "Typed", { source_uuid: "start" });
        write([...branch, queued]);
        const one = yield* read();
        expect(one.items.map((item) => item.id)).toEqual(["start", "answer"]);
        // Only the copy names the human. Both pages must agree.
        expect(one.items[0]?.author).toBe("human");

        write([
          ...branch,
          queued,
          ...Array.from({ length: 63 }, (_, index) =>
            row("r" + index, index === 0 ? "echo" : "r" + (index - 1), "assistant", "Reply"),
          ),
        ]);
        const tail = yield* read();
        expect(tail.items[0]?.id).toEqual("start");
        expect(tail.before).toBeDefined();
        const prior = yield* read(tail.before);
        expect(prior.items[0]?.id).toEqual("start");
      }),
  );

  it("uses a valid project override only when a config directory is set", () => {
    const dir = (override: string, config = true) =>
      claudeTranscriptPath(
        {
          HOME: "/fixture",
          ...(config ? { CLAUDE_CONFIG_DIR: "custom" } : {}),
          CLAUDE_CODE_PROJECT_DIR_NAME: override,
        },
        "/work",
        sessionId,
      );
    for (const key of ["slug_2", "A".repeat(64)]) {
      expect(dir(key)).toBe("/work/custom/projects/" + key + "/transcript.jsonl");
    }
    for (const key of ["../escape", "a.b", "A".repeat(65), "NUL", "lpt7", "com1"]) {
      expect(dir(key)).toBe("/work/custom/projects/-work/transcript.jsonl");
    }
    expect(dir("slug", false)).toBe("/fixture/.claude/projects/-work/transcript.jsonl");
  });

  const projectDir = (cwd: string, platform?: NodeJS.Platform) =>
    NodePath.basename(
      NodePath.dirname(
        claudeTranscriptPath({ CLAUDE_CONFIG_DIR: "/fixture" }, cwd, sessionId, platform),
      ),
    );

  it("matches Claude's project directory name past 200 UTF-16 units", () => {
    const prefix = "/" + "a".repeat(199);
    const key = "-" + "a".repeat(199);
    expect(projectDir(prefix)).toBe(key);
    expect(projectDir(prefix + "a")).toBe(key + "-b6ymvl");
    expect(projectDir(prefix + "漢😀")).toBe(key + "-upaer1");
  });

  it("matches Claude's macOS normalization before escaping or hashing the project path", () => {
    // Project keys returned by the Agent SDK's listSessions for a decomposed é.
    const prefix = "a".repeat(199);
    expect(projectDir("/cafe\u0301", "darwin")).toBe("-caf-");
    expect(projectDir("/cafe\u0301", "linux")).toBe("-cafe-");
    expect(projectDir("/" + prefix + "e\u0301", "darwin")).toBe("-" + prefix + "-b6ymrt");
    expect(projectDir("/" + prefix + "e\u0301", "linux")).toBe("-" + prefix + "-85qlda");
  });
});
