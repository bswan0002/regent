/** Synthetic native sessions. No server, credential, recovery reader or real home. */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Real files and WAL snapshots in a disposable home.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import { claudePromptUuid } from "../src/claude/promptUuid.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import { OPENCODE_HARNESS } from "../src/opencode/harness.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { historyReader, type NativeHistoryPage } from "../src/harness/history.ts";
import { tempStateDir } from "./harness.ts";
import { expandedSkill } from "./scriptedPi.ts";

const time = "2026-11-12T01:23:45.600Z";
const at = Date.parse(time);
const text = (value: string) => ({ type: "text", text: value });
const lines = (rows: ReadonlyArray<unknown>) =>
  rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const visible = (page: NativeHistoryPage) => page.items.map((item) => item.text);
const session = (cwd: string, sessionRef = "sess-1") => ({
  cwd,
  sessionRef,
  env: { CLAUDE_CONFIG_DIR: cwd, CODEX_HOME: cwd, XDG_DATA_HOME: cwd, HOME: cwd },
});
const absent = { items: [], invalidated: true, warning: "Native history unavailable" };

const rolloutFile = (spec: ReturnType<typeof session>) => {
  const path = NodePath.join(spec.cwd, "sessions", "rollout-sess-1.jsonl");
  NodeFS.mkdirSync(NodePath.dirname(path));
  const db = new NodeSqlite.DatabaseSync(NodePath.join(spec.cwd, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES (?, ?)").run(spec.sessionRef, path);
  db.close();
  return path;
};
const event = (payload: object) => ({ timestamp: time, type: "event_msg", payload });

describe("a native history page", () => {
  it.effect(
    "reads Claude's selected branch through compaction, without replaying Regent deliveries or hidden content",
    () =>
      Effect.gen(function* () {
        const spec = session(yield* tempStateDir);
        const path = claudeTranscriptPath(spec.env, spec.cwd, spec.sessionRef);
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        const entry = (
          uuid: string,
          parentUuid: string | null,
          type: string,
          content: unknown,
          extra = {},
        ) => ({
          uuid,
          parentUuid,
          type,
          promptId: "p1",
          timestamp: time,
          sessionId: spec.sessionRef,
          message: { role: type, content },
          ...extra,
        });
        const delivery = claudePromptUuid("delivery-1");
        const rows = [
          entry("a", null, "user", "TUI input", { turnOrigin: "human" }),
          entry("rewound", "a", "assistant", "discarded"),
          entry("b", "a", "assistant", [
            { type: "thinking", thinking: "private" },
            text("Read this."),
            { type: "tool_use", id: "call-1", name: "Read", input: { file: "private" } },
          ]),
          entry("c", "b", "user", [{ type: "tool_result", content: "private" }]),
          entry("d", null, "system", "private", {
            subtype: "compact_boundary",
            logicalParentUuid: "c",
          }),
          entry("e", "d", "user", "private", { isCompactSummary: true }),
          entry("f", "e", "user", "private", { isMeta: true }),
          entry(delivery, "f", "user", "in durable messages"),
          entry("g", delivery, "user", "channel input", { turnOrigin: "peer" }),
          entry("h", "g", "assistant", [text("final\x1b[2J")]),
          entry("side", "h", "assistant", "private", { isSidechain: true }),
          { type: "last-prompt", uuid: "meta", lastPrompt: "private" },
        ];
        NodeFS.writeFileSync(path, lines(rows));
        const page = yield* CLAUDE_HARNESS.history!(spec);
        expect(page.warning).toBeUndefined();
        expect(visible(page)).toEqual([
          "TUI input",
          "Read this.",
          "Read",
          "Context compacted",
          "final",
        ]);
        expect(page.items[1]).toEqual({
          id: "b:1",
          at,
          kind: "assistant",
          text: "Read this.",
          turnId: "p1",
        });
        expect(page.items[2]).toMatchObject({ kind: "tool", toolId: "call-1" });
        expect(NodeFS.readFileSync(path, "utf8")).toBe(lines(rows));
      }),
  );

  it.effect("uses the launch HOME, rejects another Claude session, and refuses a symlink", () =>
    Effect.gen(function* () {
      const cwd = yield* tempStateDir;
      const spec = { ...session(cwd), env: { HOME: cwd } };
      const path = claudeTranscriptPath(
        { CLAUDE_CONFIG_DIR: NodePath.join(cwd, ".claude") },
        cwd,
        spec.sessionRef,
      );
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      const entry = {
        type: "user",
        message: { role: "user", content: "Typed" },
        uuid: "a",
        parentUuid: null,
        timestamp: time,
        sessionId: spec.sessionRef,
      };
      NodeFS.writeFileSync(path, lines([entry]));
      expect(visible(yield* CLAUDE_HARNESS.history!(spec))).toEqual(["Typed"]);
      NodeFS.writeFileSync(path, lines([{ ...entry, sessionId: "other" }]));
      expect(yield* CLAUDE_HARNESS.history!(spec)).toEqual(absent);
      NodeFS.renameSync(path, `${path}.old`);
      NodeFS.writeFileSync(`${path}.old`, lines([entry]));
      NodeFS.symlinkSync(`${path}.old`, path);
      expect(yield* CLAUDE_HARNESS.history!(spec)).toEqual(absent);
    }),
  );

  it.effect("permits a retry on a SQLite lock, but invalidates an unreadable snapshot", () =>
    Effect.gen(function* () {
      const spec = session(yield* tempStateDir);
      const failure = (errcode: number) =>
        historyReader(() => Promise.reject(Object.assign(new Error("private"), { errcode })))(spec);
      expect(yield* failure(517)).toEqual({ items: [], warning: "Native history busy" });
      expect(yield* failure(11)).toEqual(absent);
    }),
  );

  it.effect("declines unlinked pi v1 logs without treating them as selected branches", () =>
    Effect.gen(function* () {
      const cwd = yield* tempStateDir;
      const spec = session(cwd, NodePath.join(cwd, "legacy.jsonl"));
      for (const version of [1, undefined]) {
        NodeFS.writeFileSync(
          spec.sessionRef,
          lines([
            { type: "session", version, id: "legacy", cwd },
            {
              type: "message",
              timestamp: time,
              message: { role: "assistant", content: "discarded" },
            },
          ]),
        );
        expect(yield* PI_HARNESS.history!(spec)).toEqual(absent);
      }
    }),
  );

  it.effect("names a pi prompt by when pi created it, and never shows a skill's file", () =>
    Effect.gen(function* () {
      const cwd = yield* tempStateDir;
      const spec = session(cwd, NodePath.join(cwd, "skills.jsonl"));
      const prompt = (id: string, parentId: string | null, text: string, timestamp?: number) => ({
        id,
        parentId,
        timestamp: time,
        type: "message",
        message: { role: "user", content: [{ type: "text", text }], timestamp },
      });
      NodeFS.writeFileSync(
        spec.sessionRef,
        lines([
          { type: "session", version: 3, id: "skills", cwd },
          prompt("a", null, expandedSkill("review", "Secret.\n</skill>\n\nMore.", "the diff"), 41),
          prompt("b", "a", "Typed."),
        ]),
      );
      const { items } = yield* PI_HARNESS.history!(spec);
      expect(items.map(({ text, inputId }) => [text, inputId])).toEqual([
        ["/skill:review the diff", "pi:41"],
        ["Typed.", undefined],
      ]);
    }),
  );

  it.effect("follows pi parentId across pages even as the active session grows", () =>
    Effect.gen(function* () {
      const cwd = yield* tempStateDir;
      const spec = session(cwd, NodePath.join(cwd, "attached.jsonl"));
      const header = { type: "session", version: 3, id: "different-from-file-name", cwd };
      const entry = (id: string, parentId: string | null, role: string, content: unknown) => ({
        id,
        parentId,
        timestamp: time,
        type: "message",
        message: { role, content },
      });
      NodeFS.writeFileSync(
        spec.sessionRef,
        lines([
          header,
          entry("first", null, "user", [
            text('<regent-role name="test">\nprivate\n</regent-role>\n\nTUI prompt'),
          ]),
          entry("rewound", "first", "assistant", [text("discarded")]),
          entry("skill", "first", "user", [
            text(
              '<skill name="check" location="private">\nprivate instructions\n</skill>\n\ncheck this',
            ),
          ]),
          {
            type: "custom_message",
            customType: "regent",
            content: "delivered",
            details: { deliveryId: "d" },
            id: "custom",
            parentId: "skill",
            timestamp: time,
          },
          {
            id: "compact",
            parentId: "custom",
            timestamp: time,
            type: "compaction",
            summary: "private",
          },
          entry("tools", "compact", "assistant", [
            { type: "thinking", thinking: "private" },
            text("Before "),
            text("read"),
            { type: "toolCall", id: "call", name: "read", arguments: { path: "private" } },
          ]),
          entry("result", "tools", "toolResult", [text("private")]),
          ...Array.from({ length: 64 }, (_, i) =>
            entry(`r${i}`, i === 0 ? "result" : `r${i - 1}`, "assistant", [text(`reply ${i} 😀`)]),
          ),
        ]),
      );
      const first = yield* PI_HARNESS.history!(spec);
      expect(first.items).toHaveLength(64);
      expect(first.items[0]?.text).toBe("reply 0 😀");
      expect(first.before).toBeDefined();
      expect(first.before).not.toContain(cwd);
      NodeFS.appendFileSync(spec.sessionRef, lines([entry("last", "r63", "user", "New")]));
      const older = yield* PI_HARNESS.history!(spec, first.before);
      expect(visible(older)).toEqual([
        "TUI prompt",
        "/skill:check check this",
        "Context compacted",
        "Before read",
        "read",
      ]);
      expect(older.before).toBeUndefined();
      expect(older.warning).toBeUndefined();
      const latest = yield* PI_HARNESS.history!(spec);
      expect(latest.items.slice(0, -1)).toEqual(first.items.slice(1));
      expect(latest.items.at(-1)?.text).toBe("New");
      NodeFS.writeFileSync(spec.sessionRef, lines([{ ...header, id: "replacement" }]));
      expect(latest.source).toMatch(/^[0-9a-f]{24}$/);
      expect(latest.source).toBe(first.source);
      expect(older.source).toBe(first.source);
      expect(yield* PI_HARNESS.history!(spec, first.before)).toEqual(absent);
      expect((yield* PI_HARNESS.history!(spec)).source).not.toBe(first.source);
    }),
  );

  it.effect(
    "caps long text on UTF-8 boundaries, skips an incomplete write, and bounds an invisible tail",
    () =>
      Effect.gen(function* () {
        const cwd = yield* tempStateDir;
        const spec = session(cwd, NodePath.join(cwd, "large.jsonl"));
        const row = (id: string, parentId: string | null, content: string, role = "assistant") => ({
          type: "message",
          timestamp: time,
          id,
          parentId,
          message: { role, content: [text(content)] },
        });
        const prefix = lines([
          { type: "session", version: 3, id: "a", cwd },
          row("start", null, "Begin"),
          row("long", "start", "A" + "😀".repeat(40_000)),
        ]);
        NodeFS.writeFileSync(spec.sessionRef, prefix + '{"type":"message"');
        const page = yield* PI_HARNESS.history!(spec);
        expect(page.warning).toBeDefined();
        expect(page.items.map((item) => item.id)).toEqual(["start:0", "long:0"]);
        expect(page.items[1]?.text).toMatch(/^A😀+…$/u);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(192 * 1024);
        const tail = Array.from({ length: 41 }, (_, i) =>
          row(`i${i}`, i === 0 ? "long" : `i${i - 1}`, "z".repeat(60 * 1024), "toolResult"),
        );
        NodeFS.writeFileSync(spec.sessionRef, prefix + lines(tail));
        const empty = yield* PI_HARNESS.history!(spec);
        expect(empty.items).toEqual([]);
        expect(empty.before).toBeDefined();
        const older = yield* PI_HARNESS.history!(spec, empty.before);
        expect(older.items).toEqual(page.items);
      }),
  );

  it.effect("pages Codex's projection by ordinal and thread, including the live WAL", () =>
    Effect.gen(function* () {
      const spec = session(yield* tempStateDir);
      const state = NodePath.join(spec.cwd, "state_5.sqlite");
      const setPath = (suffix: string) => {
        const index = new NodeSqlite.DatabaseSync(state);
        index.exec("CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
        index
          .prepare("INSERT OR REPLACE INTO threads VALUES (?, ?)")
          .run(
            spec.sessionRef,
            NodePath.join(
              spec.cwd,
              "sessions",
              `rollout-2026-11-12T01-23-45-${spec.sessionRef}${suffix}.jsonl`,
            ),
          );
        index.close();
      };
      setPath("");
      const file = NodePath.join(spec.cwd, "thread_history_1.sqlite");
      const db = new NodeSqlite.DatabaseSync(file);
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE thread_items(thread_id, turn_id, item_id, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json);
        CREATE UNIQUE INDEX idx_thread_items_page ON thread_items(thread_id,rollout_ordinal);
      `);
      const insert = db.prepare("INSERT INTO thread_items VALUES (?, 'turn', ?, ?, ?, ?)");
      const add = (index: number, item: unknown, thread = spec.sessionRef) =>
        insert.run(thread, `message-${index}`, index, at, JSON.stringify(item));
      try {
        add(0, { type: "userMessage", content: [text("attached")], clientId: "tui-uuid" });
        add(1, { type: "userMessage", content: [text("delivered")], clientId: "regent:d1" });
        add(2, { type: "agentMessage", text: "wrong session" }, "another");
        add(2, { type: "commandExecution", command: "private", aggregatedOutput: "private" });
        add(3, {
          type: "agentMessage",
          text: "private",
          moderation: { display: { mode: "hide" } },
        });
        add(4, { type: "contextCompaction" });
        add(5, { type: "reasoning", content: ["private"] });
        for (let i = 6; i < 70; i++) add(i, { type: "agentMessage", text: "Same answer" });
        const first = yield* CODEX_HARNESS.history!(spec);
        expect(first.items).toHaveLength(64);
        expect(first.items[0]).toEqual({
          id: "message-6",
          at,
          kind: "assistant",
          text: "Same answer",
          turnId: "turn",
        });
        add(70, { type: "agentMessage", text: "more" });
        const older = yield* CODEX_HARNESS.history!(spec, first.before);
        // The TUI gives its input a client id.
        expect(older.items[0]?.author).toBe("human");
        expect(visible(older)).toEqual([
          "attached",
          "command",
          "Assistant message unavailable",
          "Context compacted",
        ]);
        expect(older.before).toBeUndefined();
        expect(
          yield* CODEX_HARNESS.history!({ ...spec, sessionRef: "another" }, first.before),
        ).toEqual(absent);
        // A reverted thread retains its old rows under its stable public ID.
        const replacement = "10000000-0000-4000-8000-000000000001";
        setPath(`_${replacement}`);
        add(71, { type: "agentMessage", text: "after revert" }, replacement);
        const reverted = yield* CODEX_HARNESS.history!(spec);
        expect(visible(reverted)).toEqual(["after revert"]);
        expect(reverted.source).not.toBe(first.source);
        expect(yield* CODEX_HARNESS.history!(spec, first.before)).toEqual(absent);
        setPath("");
      } finally {
        db.close();
      }
      const offline = yield* CODEX_HARNESS.history!(spec);
      expect(offline.items.at(-1)?.text).toBe("more");
      expect(NodeFS.readdirSync(spec.cwd).sort()).toEqual([
        "state_5.sqlite",
        "thread_history_1.sqlite",
      ]);
    }),
  );

  it.effect("keeps the final answer after an oversized group of calls in one pi message", () =>
    Effect.gen(function* () {
      const cwd = yield* tempStateDir;
      const spec = session(cwd, NodePath.join(cwd, "long.jsonl"));
      const content = Array.from({ length: 70 }, (_, i) => ({
        type: "toolCall",
        id: String(i),
        name: "read",
      }));
      NodeFS.writeFileSync(
        spec.sessionRef,
        lines([
          { type: "session", version: 3, id: "long", cwd },
          {
            id: "first",
            type: "message",
            parentId: null,
            timestamp: time,
            message: { role: "assistant", content: [...content, text("Done.")] },
          },
        ]),
      );
      const page = yield* PI_HARNESS.history!(spec);
      expect(page.items).toHaveLength(64);
      expect(page.items.at(-1)?.text).toBe("Done.");
      expect(page.items[0]?.toolId).toBe("7");
      expect(page.warning).toBeDefined();
    }),
  );

  const overlap = (last: string, restricted: string, id = "overlap") => {
    const message = "withdrawn".repeat(30);
    const legacy = event({
      type: "agent_message",
      message,
      moderation: { item_id: id, moderated: restricted === "legacy" },
    });
    const completion = event({
      type: "item_completed",
      turn_id: "t1",
      item: {
        id,
        type: "AgentMessage",
        content: [{ type: "Text", text: message }],
        ...(restricted === "completion" ? { moderation: { moderated: true } } : {}),
      },
    });
    return last === "completion"
      ? ([legacy, completion] as const)
      : ([completion, legacy] as const);
  };
  const limits = ["rows", "bytes"].flatMap((limit) =>
    ["completion", "legacy"].map((last) => ({ limit, last })),
  );

  it.effect.each(
    limits.flatMap((pair) =>
      ["completion", "legacy"].map((restricted) => ({ ...pair, restricted })),
    ),
  )(
    "hides a restricted Codex $restricted before paging by $limit, $last last",
    ({ limit, last, restricted }) =>
      Effect.gen(function* () {
        const spec = session(yield* tempStateDir);
        const path = rolloutFile(spec);
        // Fill the page so either representation fits but the two together would overflow.
        const newer = Array.from({ length: limit === "rows" ? 63 : 4 }, (_, i) =>
          event({
            type: "user_message",
            id: `n-${i}`,
            message: limit === "rows" ? "next" : "x".repeat(49000),
          }),
        );
        NodeFS.writeFileSync(
          path,
          lines([
            { type: "session_meta", payload: { id: spec.sessionRef } },
            event({ type: "user_message", message: "earlier".repeat(100) }),
            ...overlap(last, restricted),
            ...newer,
          ]),
        );
        const first = yield* CODEX_HARNESS.history!(spec);
        expect(first.items.some((item) => item.text.includes("withdrawn"))).toBe(false);
        expect(first.before).toBeDefined();
        const earlier = yield* CODEX_HARNESS.history!(spec, first.before);
        expect(visible(earlier)).toEqual(["earlier".repeat(100)]);
        expect(earlier.before).toBeUndefined();
        expect(first.items[0]).toMatchObject({ id: "overlap", kind: "notice", turnId: "t1" });
        expect(first.items.slice(1).map((item) => item.id)).toEqual(newer.map((_, i) => `n-${i}`));
        expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(192 * 1024);
      }),
  );

  it.effect.each(limits)(
    "defers a possible Codex duplicate at the raw $limit limit, $last last",
    ({ limit, last }) =>
      Effect.gen(function* () {
        const spec = session(yield* tempStateDir);
        const path = rolloutFile(spec);
        const [older, newer] = overlap(last, "legacy");
        const ignored = (body = "") => ({ type: "response_item", payload: { body } });
        const padding =
          limit === "rows"
            ? Array.from({ length: 511 }, () => ignored())
            : [
                ignored(
                  "x".repeat(2 * 1024 * 1024 - Buffer.byteLength(lines([newer, ignored()])) - 8),
                ),
              ];
        NodeFS.writeFileSync(
          path,
          lines([
            { type: "session_meta", payload: { id: spec.sessionRef } },
            older,
            newer,
            ...padding,
          ]),
        );
        const latest = yield* CODEX_HARNESS.history!(spec);
        expect(latest.items).toEqual([]);
        expect(latest.before).toBeDefined();
        NodeFS.appendFileSync(path, lines([event({ type: "user_message", message: "later" })]));
        const earlier = yield* CODEX_HARNESS.history!(spec, latest.before);
        expect(visible(earlier)).toEqual(["Assistant message unavailable"]);
        expect(earlier.items[0]).toMatchObject({ id: "overlap", turnId: "t1" });
        expect(earlier.before).toBeUndefined();
      }),
  );

  it.effect.each(limits)(
    "resolves interleaved Codex answers on both sides of a raw $limit cut, $last last",
    ({ limit, last }) =>
      Effect.gen(function* () {
        const spec = session(yield* tempStateDir);
        const path = rolloutFile(spec);
        const [older, newer] = overlap(last, last === "completion" ? "legacy" : "completion");
        const other = event({
          type: "item_completed",
          turn_id: "t1",
          item: { type: "AgentMessage", id: "other", text: "Independent answer" },
        });
        const between = [other, event({ type: "user_message", id: "steer", message: "Adjust" })];
        const padding =
          limit === "rows"
            ? Array.from({ length: 509 }, () => event({ type: "token_count" }))
            : [
                event({
                  type: "token_count",
                  body: "x".repeat(
                    2 * 1024 * 1024 -
                      Buffer.byteLength(
                        lines([...between, newer, event({ type: "token_count", body: "" })]),
                      ) -
                      8,
                  ),
                }),
              ];
        NodeFS.writeFileSync(
          path,
          lines([
            { type: "session_meta", payload: { id: spec.sessionRef } },
            older,
            ...between,
            newer,
            ...padding,
          ]),
        );
        const head = yield* CODEX_HARNESS.history!(spec);
        expect(head.items.some((item) => item.text.includes("withdrawn"))).toBe(false);
        expect(head.before).toBeDefined();
        const prior = yield* CODEX_HARNESS.history!(spec, head.before);
        expect(prior.before).toBeUndefined();
        expect([...prior.items, ...head.items].map((item) => item.text)).toEqual([
          "Independent answer",
          "Adjust",
          "Assistant message unavailable",
        ]);
      }),
  );

  it.effect("keeps a verified Codex pair that spans the scan's lookahead", () =>
    Effect.gen(function* () {
      const spec = session(yield* tempStateDir);
      const path = rolloutFile(spec);
      const [older, newer] = overlap("completion", "neither");
      const padding = Array.from({ length: 300 }, () => event({ type: "token_count" }));
      NodeFS.writeFileSync(
        path,
        lines([
          { type: "session_meta", payload: { id: spec.sessionRef } },
          ...padding,
          older,
          ...padding,
          newer,
        ]),
      );
      const head = yield* CODEX_HARNESS.history!(spec);
      expect(head.items).toMatchObject([{ id: "overlap", kind: "assistant" }]);
      expect(head.warning).toBeUndefined();
      expect(head.before).toBeDefined();
    }),
  );

  it.effect("replays the same visibility decision across a page of tools and an append", () =>
    Effect.gen(function* () {
      const spec = session(yield* tempStateDir);
      const path = rolloutFile(spec);
      const [older, newer] = overlap("completion", "legacy", "message|one");
      const tools = Array.from({ length: 64 }, (_, i) =>
        event({
          type: "item_completed",
          turn_id: "t1",
          item: { id: `tool-${i}`, type: "CommandExecution" },
        }),
      );
      NodeFS.writeFileSync(
        path,
        lines([{ type: "session_meta", payload: { id: spec.sessionRef } }, older, ...tools, newer]),
      );
      const first = yield* CODEX_HARNESS.history!(spec);
      expect(first.items.at(-1)).toMatchObject({ kind: "notice", turnId: "t1" });
      expect(first.before).toBeDefined();
      NodeFS.appendFileSync(path, lines([event({ type: "user_message", message: "new" })]));
      const previous = yield* CODEX_HARNESS.history!(spec, first.before);
      expect(previous.before).toBeUndefined();
      expect(visible(previous)).toEqual(["command"]);
      expect([...previous.items, ...first.items.slice(0, -1)].map((item) => item.id)).toEqual(
        tools.map((_, i) => `tool-${i}`),
      );
    }),
  );

  it.effect("does not emit a Codex answer or loop if no scan can verify it", () =>
    Effect.gen(function* () {
      const spec = session(yield* tempStateDir);
      const path = rolloutFile(spec);
      const [older, newer] = overlap("completion", "legacy");
      NodeFS.writeFileSync(
        path,
        lines([
          { type: "session_meta", payload: { id: spec.sessionRef } },
          older,
          ...Array.from({ length: 511 }, () => event({ type: "token_count" })),
          newer,
        ]),
      );
      const page = yield* CODEX_HARNESS.history!(spec);
      expect(visible(page)).toEqual(["Assistant message unavailable"]);
      expect(page.warning).toBeDefined();
      expect(page.before).toBeUndefined();
    }),
  );

  it.effect("keeps every unrelated Codex answer through repeated page and scan cuts", () =>
    Effect.gen(function* () {
      const spec = session(yield* tempStateDir);
      const path = rolloutFile(spec);
      const answer = (i: number) =>
        event({
          type: "item_completed",
          turn_id: `turn-${i}`,
          item: { id: `answer-${i}`, type: "AgentMessage", text: "same text" },
        });
      const rows = Array.from({ length: 530 }, (_, i) => answer(i));
      NodeFS.writeFileSync(
        path,
        lines([{ type: "session_meta", payload: { id: spec.sessionRef } }, ...rows]),
      );
      let page = yield* CODEX_HARNESS.history!(spec);
      const saved = [...page.items];
      NodeFS.appendFileSync(path, lines([answer(531)]));
      for (let index = 1; index < 9; index++) {
        expect(page.before).toBeDefined();
        page = yield* CODEX_HARNESS.history!(spec, page.before);
        saved.unshift(...page.items);
      }
      expect(page.before).toBeUndefined();
      expect(saved.map((item) => item.id)).toEqual(rows.map((_, i) => `answer-${i}`));
      expect(saved.every((item) => item.text === "same text")).toBe(true);
    }),
  );

  it.effect("reads one indexed Codex rollout without duplicating raw model records", () =>
    Effect.gen(function* () {
      const spec = session(yield* tempStateDir);
      const path = rolloutFile(spec);
      const rows = [
        { type: "session_meta", timestamp: time, payload: { id: spec.sessionRef } },
        event({ type: "user_message", message: "typed" }),
        { type: "response_item", timestamp: time, payload: { role: "user", content: "injected" } },
        event({ type: "agent_message", message: "answer" }),
        event({
          type: "item_completed",
          turn_id: "t0",
          item: {
            id: "msg-1",
            type: "AgentMessage",
            content: [{ type: "Text", text: "withdrawn" }],
          },
        }),
        event({
          type: "agent_message",
          message: "withdrawn",
          moderation: { item_id: "msg-1", moderated: true },
        }),
        event({
          type: "agent_message",
          message: "new format",
          moderation: { item_id: "a", moderated: false },
        }),
        event({
          type: "item_completed",
          turn_id: "t1",
          item: { id: "a", type: "AgentMessage", content: [{ type: "Text", text: "new format" }] },
        }),
      ];
      NodeFS.writeFileSync(path, lines(rows));
      const legacy = yield* CODEX_HARNESS.history!(spec);
      expect(visible(legacy)).toEqual([
        "typed",
        "answer",
        "Assistant message unavailable",
        "new format",
      ]);
      // Codex's own input has no client id, so nothing says a person sent it.
      expect(legacy.items[0]?.author).toBeUndefined();
      expect(legacy.items[1]?.unkeyed).toBe(true);
      expect(legacy.items[2]).toMatchObject({ id: "msg-1", kind: "notice" });
      expect(legacy.items[2]?.unkeyed).toBeUndefined();
      expect(legacy.items[3]?.unkeyed).toBeUndefined();
      expect(legacy.items[3]?.turnId).toBe("t1");
      // Both representations can be present in either order.
      NodeFS.writeFileSync(
        path,
        lines([...rows.slice(0, 4), ...rows.slice(4, 6).reverse(), ...rows.slice(6).reverse()]),
      );
      const reordered = yield* CODEX_HARNESS.history!(spec);
      expect(visible(reordered)).toEqual(visible(legacy));
      expect(reordered.items[3]?.turnId).toBe("t1");
      NodeFS.writeFileSync(
        path,
        lines([{ type: "session_meta", payload: { id: "wrong-session" } }, ...rows.slice(1)]),
      );
      expect(yield* CODEX_HARNESS.history!(spec)).toEqual(absent);
    }),
  );

  it.effect(
    "joins only OpenCode's own parts, supports older inline data, and never shows synthetic messages",
    () =>
      Effect.gen(function* () {
        const spec = session(yield* tempStateDir);
        const root = NodePath.join(spec.cwd, "opencode");
        NodeFS.mkdirSync(root);
        const db = new NodeSqlite.DatabaseSync(NodePath.join(root, "opencode.db"));
        db.exec(`
        CREATE TABLE session_v2(id TEXT PRIMARY KEY, revert TEXT);
        CREATE TABLE session_message(id, session_id, seq INTEGER, time_created INTEGER, type, data);
        CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message(session_id,seq);
        CREATE TABLE session_part(session_id, message_id, ordinal INTEGER, type, data);
        CREATE INDEX session_part_session_message_idx ON session_part(session_id,message_id,ordinal);
      `);
        db.prepare("INSERT INTO session_v2 VALUES (?, NULL)").run(spec.sessionRef);
        const add = (seq: number, type: string, data: unknown) =>
          db
            .prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
            .run(`msg_${seq}`, spec.sessionRef, seq, at, type, JSON.stringify(data));
        add(1, "user", { text: "attached" });
        add(2, "synthetic", { text: "private" });
        add(3, "user", { text: "delivery", metadata: { regent: "regent:d" } });
        add(4, "assistant", { content: [text("inline")] });
        add(5, "compaction", { status: "completed", summary: "private" });
        add(6, "assistant", { content: [] });
        const part = (
          ordinal: number,
          data: { type: string } & Record<string, unknown>,
          id = spec.sessionRef,
        ) =>
          db
            .prepare("INSERT INTO session_part VALUES (?, 'msg_6', ?, ?, ?)")
            .run(id, ordinal, data.type, JSON.stringify(data));
        part(0, { type: "reasoning", text: "private" });
        part(1, text("other session"), "another");
        part(2, { type: "tool", id: "call", name: "read", state: { input: "private" } });
        part(3, text("answer"));
        part(4, text("x".repeat(300_000)));
        part(5, text("after oversized block"));
        db.close();
        const page = yield* OPENCODE_HARNESS.history!(spec);
        expect(visible(page)).toEqual([
          "attached",
          "inline",
          "Context compacted",
          "read",
          "answer",
          "after oversized block",
        ]);
        expect(page.items.at(-3)?.toolId).toBe("call");
        expect(page.items.at(-2)?.id).toBe("msg_6:0");
        expect(page.items.at(-1)?.id).toBe("msg_6:2");
        expect(page.warning).toBeDefined();
        const undo = new NodeSqlite.DatabaseSync(NodePath.join(root, "opencode.db"));
        const more = Array.from({ length: 70 }, (_, i) => text("Step " + i));
        undo.prepare("INSERT INTO session_message VALUES ('msg_7', ?, 7, ?, 'assistant', ?)").run(
          spec.sessionRef,
          at,
          JSON.stringify({
            content: [text(""), { type: "tool", id: "tool", name: "read" }, ...more],
          }),
        );
        const tail = yield* OPENCODE_HARNESS.history!(spec);
        expect(tail.items).toHaveLength(64);
        expect(tail.items.at(-1)).toMatchObject({ id: "msg_7:70", text: "Step 69" });
        expect(tail.warning).toBeDefined();
        undo.exec("UPDATE session_v2 SET revert='{}'");
        undo.close();
        expect(yield* OPENCODE_HARNESS.history!(spec)).toEqual(absent);
      }),
  );

  it.effect(
    "returns a path-free warning for unavailable sessions and never creates missing files",
    () =>
      Effect.gen(function* () {
        const spec = session(yield* tempStateDir);
        for (const harness of [CLAUDE_HARNESS, CODEX_HARNESS, OPENCODE_HARNESS, PI_HARNESS]) {
          expect(yield* harness.history!(spec)).toEqual(absent);
        }
        expect(NodeFS.readdirSync(spec.cwd)).toEqual([]);
      }),
  );
});
