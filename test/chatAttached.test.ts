/** The real Attach wrapper and Chat wire on fake harnesses, with their native files in a disposable home. */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Native JSONL sessions and SQLite indices in the test's temporary directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import { UNIDENTIFIED_AGENT } from "../src/engine/Module.ts";
import { agentSpeaker } from "../src/client/Verbs.ts";
import { ThreadChat } from "../src/chat/operations.ts";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import { OPENCODE_HARNESS } from "../src/opencode/harness.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { makeChatSource } from "../src/tui/chatSource.ts";
import { setupAttach, setupFamily } from "./attachFixture.ts";
import { connect, tempStateDir } from "./harness.ts";
import { KEYS, renderTui } from "./tuiRender.ts";

const adapters = {
  claude: CLAUDE_HARNESS,
  pi: PI_HARNESS,
  codex: CODEX_HARNESS,
  opencode: OPENCODE_HARNESS,
};
const task = "What is the next stop?";
const answer = "Central Station";
const timestamp = "2026-11-12T01:23:45.600Z";

const writeTurn = (
  harness: keyof typeof adapters,
  root: string,
  cwd: string,
  sessionId: string,
) => {
  const write = (file: string, ...rows: readonly object[]) => {
    expect(file.startsWith(root + NodePath.sep)).toBe(true);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  };
  const prompt = { role: "user", content: task };
  const result = { role: "assistant", content: [{ type: "text", text: answer }] };
  switch (harness) {
    case "claude":
      return write(
        claudeTranscriptPath({ CLAUDE_CONFIG_DIR: root }, cwd, sessionId),
        { uuid: "a", parentUuid: null, sessionId, timestamp, type: "user", message: prompt },
        { uuid: "b", parentUuid: "a", sessionId, timestamp, type: "assistant", message: result },
      );
    case "pi":
      return write(
        sessionId,
        { type: "session", version: 3, id: "s", cwd },
        { type: "message", id: "a", parentId: null, timestamp, message: prompt },
        { type: "message", id: "b", parentId: "a", timestamp, message: result },
      );
    case "codex": {
      const path = NodePath.join(root, "sessions", `rollout-${sessionId}.jsonl`);
      using db = new NodeSqlite.DatabaseSync(NodePath.join(root, "state_5.sqlite"));
      db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
      db.prepare("INSERT INTO threads VALUES (?,?)").run(sessionId, path);
      return write(
        path,
        { type: "session_meta", payload: { id: sessionId } },
        { timestamp, type: "event_msg", payload: { type: "user_message", message: task } },
        { timestamp, type: "event_msg", payload: { type: "agent_message", message: answer } },
      );
    }
    case "opencode": {
      using db = new NodeSqlite.DatabaseSync(NodePath.join(root, "opencode.db"));
      db.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY, revert TEXT);
        CREATE TABLE session_message(id, session_id, seq INTEGER, time_created INTEGER, type, data);
        CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message(session_id,seq);
        CREATE TABLE session_part(session_id, message_id, ordinal INTEGER, type, data);
        CREATE INDEX session_part_session_message_idx ON session_part(session_id,message_id,ordinal);`);
      db.prepare("INSERT INTO session_v2 VALUES (?, NULL)").run(sessionId);
      const add = db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)");
      add.run("a", sessionId, 1, Date.parse(timestamp), "user", JSON.stringify({ text: task }));
      add.run("b", sessionId, 2, Date.parse(timestamp), "assistant", JSON.stringify(result));
    }
  }
};

const attached = (harness: keyof typeof adapters) =>
  Effect.gen(function* () {
    const root = yield* tempStateDir;
    const { world, here, fake } = yield* setupAttach({
      harness,
      root,
      projectToml: `[roles.local.launch.env]
CLAUDE_CONFIG_DIR = "${root}"
CODEX_HOME = "${root}"
CODEX_SQLITE_HOME = "${root}"
OPENCODE_DB = "${root}/opencode.db"
`,
      definitions: (entries) =>
        entries.map((entry) =>
          entry.name === harness ? { ...entry, history: adapters[harness].history } : entry,
        ),
      // The fake normally names every new session like a pi path. Shared servers use ids.
      drivers: (fakes) => ({
        [harness]: {
          start: (spec) =>
            fakes[harness].driver.start({
              ...spec,
              sessionRef: spec.sessionRef ?? "session-1",
            }),
        },
      }),
    });
    const { thread } = yield* world.verbs.human.create({
      where: { project: "alpha" },
      role: "local",
    });
    const wrapper = here(thread.id);
    yield* wrapper.ready();
    yield* wrapper.started;
    yield* world.drain();
    const before = yield* world.regent.show(thread.id);
    const shared = harness === "codex" || harness === "opencode";
    expect(before.attach).toMatchObject({ status: "running", shared });
    const ref = before.session.current!;
    writeTurn(harness, root, before.cwd, ref);

    const chat = makeChatSource({
      configDir: world.configDir,
      current: () => world.client,
      connect: connect(world.socketPath),
      speaker: { kind: "human" },
    });
    return { world, fake, thread, wrapper, before, shared, chat, root, ref };
  });

describe("Chat on an existing attached Thread", () => {
  it.effect(
    "keeps an agent's attribution and rejects a stale session without sending as the user",
    () =>
      Effect.gen(function* () {
        const { world, parent, child, here, asParent } = yield* setupFamily();
        const wrapper = here(child.id);
        yield* wrapper.ready();
        yield* wrapper.started;
        yield* world.drain();
        const shared = { configDir: world.configDir, connect: connect(world.socketPath) };
        let session = asParent.session;
        const identified = makeChatSource({
          ...shared,
          current: () => world.client,
          speaker: agentSpeaker({ ...asParent, session: () => session }),
        });
        const shell = yield* connect(world.socketPath, { unidentifiedAgent: true });
        const unknown = makeChatSource({
          ...shared,
          current: () => shell,
          speaker: { kind: "human", unidentifiedAgent: true },
        });
        const send = (source: typeof identified, body: string) =>
          Effect.promise(source.prepare(child.id, { kind: "message", body }));
        expect(identified.read).toBeUndefined();
        expect(unknown.read).toBeUndefined();
        expect((yield* send(identified, "From parent")).kind).toBe("ok");
        yield* world.drain();
        session = "wrong-session";
        expect((yield* send(identified, "Wrong session")).kind).toBe("err");
        yield* world.drain();
        expect((yield* send(unknown, "From shell")).kind).toBe("ok");
        yield* world.drain();
        const { recentMessages } = yield* world.regent.show(child.id);
        expect(recentMessages.slice(0, 2)).toMatchObject([
          { body: "From shell", sender: UNIDENTIFIED_AGENT },
          { body: "From parent", senderThreadId: parent.id },
        ]);
        expect(recentMessages.some((row) => row.body === "Wrong session")).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("tracks a shared OpenCode undo and recovery without a Driver or Daemon event", () =>
    Effect.gen(function* () {
      const { world, before, chat, wrapper, root, ref } = yield* attached("opencode");
      expect(before).toMatchObject({
        mode: "attached",
        turnState: "idle",
        attach: { shared: true },
      });
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      const tui = yield* renderTui(80, 24, { chat, all: true });
      yield* tui.emit({ loaded: true, threads: [before], attention: [] });
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the attached answer", () => tui.raw().includes(answer));
      yield* tui.press("Keep this draft");
      yield* tui.renders("the draft", () => tui.raw().includes("Keep this draft"));
      using db = new NodeSqlite.DatabaseSync(NodePath.join(root, "opencode.db"));
      const undo = db.prepare("UPDATE session_v2 SET revert = ? WHERE id = ?");
      undo.run(JSON.stringify({ messageID: "a" }), ref);
      vi.advanceTimersByTime(8000);
      yield* tui.renders("the OpenCode undo", () =>
        tui.raw().includes("Native history unavailable"),
      );
      expect(tui.raw()).not.toContain(answer);
      yield* tui.press("!");
      yield* tui.renders("the preserved draft", () => tui.raw().includes("Keep this draft!"));
      undo.run(null, ref);
      vi.advanceTimersByTime(8000);
      yield* tui.renders("the restored OpenCode session", () => tui.raw().includes(answer));
      yield* world.drain();
      expect(yield* world.regent.show(before.id)).toEqual(before);
      yield* wrapper.exited();
      yield* world.drain();
    }).pipe(Effect.scoped),
  );

  it.effect.each(["claude", "pi", "codex", "opencode"] as const)(
    "reads %s history without taking the Lease and preserves delivery on retry",
    (harness) =>
      Effect.gen(function* () {
        const { world, fake, thread, wrapper, before, shared, chat } = yield* attached(harness);
        const snapshot = Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(world.socketPath);
            return yield* client.subscribe(ThreadChat, { threadId: thread.id }).pipe(
              Stream.takeUntil((event) => event.type === "native"),
              Stream.runCollect,
            );
          }),
        );
        const history = yield* snapshot;
        // A shared server has a Driver even while its attached TUI is idle.
        expect(history[1]).toMatchObject({ type: "live", driven: shared });
        const tail = history.at(-1)!;
        const refresh = yield* world.client
          .subscribe(ThreadChat, { threadId: thread.id, page: { session: tail.session } })
          .pipe(Stream.runCollect);
        expect(refresh).toEqual([tail]);
        expect(history.at(-1)).toMatchObject({
          type: "native",
          items: [
            { kind: "user", text: task },
            { kind: "assistant", text: answer },
          ],
        });
        yield* world.drain();
        expect(yield* world.regent.show(thread.id)).toEqual(before);
        expect(fake.processes).toHaveLength(shared ? 1 : 0);

        const body = "Which platform?";
        const send = chat.prepare(thread.id, { kind: "message", body });
        expect((yield* Effect.promise(send)).kind).toBe("ok");
        yield* world.drain();
        expect((yield* Effect.promise(send)).kind).toBe("ok");
        yield* world.drain();
        const sent = yield* world.regent.show(thread.id);
        expect(sent.session).toEqual(before.session);
        expect(sent.recentMessages).toMatchObject([{ body, sender: "human" }]);
        // A shared server can prompt immediately. With no separate TUI adapter the Message waits.
        expect(fake.prompts).toHaveLength(shared ? 1 : 0);
        yield* wrapper.exited();
        yield* world.drain();
        const detached = yield* world.regent.show(thread.id);
        expect(detached).toMatchObject({ mode: "headless", session: before.session });
        expect(fake.prompts).toHaveLength(1);
        expect(fake.processes).toHaveLength(1);
        const reopened = yield* snapshot;
        expect(reopened[0]).toMatchObject({
          type: "recorded",
          items: [{ kind: "message", text: body, author: "human" }],
        });
        expect(reopened.at(-1)).toMatchObject({
          type: "native",
          session: history.at(-1)?.session,
          items: history.at(-1)?.items,
        });
      }).pipe(Effect.scoped),
  );
});
