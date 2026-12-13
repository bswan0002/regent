/** Offline benchmark for the four production adapters. All sessions are synthetic. */
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

NodeAssert.ok(process.argv.length === 3, "Usage: node bench.mjs PATH_TO_PRODUCTION_CHECKOUT");
const checkout = NodePath.resolve(process.argv[2]);
const fromCheckout = NodeModule.createRequire(NodePath.join(checkout, "package.json"));
const load = (file) => import(NodeURL.pathToFileURL(NodePath.join(checkout, "src", file)));
const { runPromise } = await import(NodeURL.pathToFileURL(fromCheckout.resolve("effect/Effect")));
const { CLAUDE_HARNESS } = await load("claude/harness.ts");
const { PI_HARNESS } = await load("pi/harness.ts");
const { CODEX_HARNESS } = await load("codex/harness.ts");
const { OPENCODE_HARNESS } = await load("opencode/harness.ts");
const { claudeTranscriptPath } = await load("claude/transcript.ts");

const sessionRef = "0193ab91-c345-7090-8123-000000000001";
const messages = 10_000;
const warmups = 5;
const samples = 100;
const start = Date.parse("2026-11-12T01:23:45.600Z");
const body = (i) => String(i) + " " + "A note for the next step. 你好 — café 🗒️\n".repeat(6);
const block = (i) => ({ type: "text", text: body(i) });
const role = (i) => (i % 2 === 0 ? "user" : "assistant");
const message = (i) => ({
  timestamp: new Date(start + i).toISOString(),
  message: { role: role(i), content: [block(i)] },
});
const lines = (record) =>
  Array.from({ length: messages }, (_, i) => JSON.stringify(record(i)) + "\n").join("");

function populate(file, write) {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec("BEGIN");
    write(db);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function fixtures(cwd) {
  const env = { HOME: cwd, CLAUDE_CONFIG_DIR: cwd, CODEX_HOME: cwd, XDG_DATA_HOME: cwd };
  const spec = { cwd, env, sessionRef };
  const claude = claudeTranscriptPath(env, cwd, sessionRef);
  NodeFS.mkdirSync(NodePath.dirname(claude), { recursive: true });
  NodeFS.writeFileSync(
    claude,
    lines((i) => ({
      ...message(i),
      type: role(i),
      uuid: "r" + i,
      parentUuid: i === 0 ? null : "r" + (i - 1),
      sessionId: sessionRef,
    })),
  );

  const pi = NodePath.join(cwd, "session.jsonl");
  const header = { type: "session", id: "session", version: 3, cwd };
  NodeFS.writeFileSync(
    pi,
    JSON.stringify(header) +
      "\n" +
      lines((i) => ({
        ...message(i),
        type: "message",
        id: "r" + i,
        parentId: i === 0 ? null : "r" + (i - 1),
      })),
  );

  // Only the schema used by the adapter is needed. Never import, initialize
  // or copy a user's database. See test/nativeHistory.test.ts in production.
  const codex = NodePath.join(cwd, "thread_history_1.sqlite");
  populate(NodePath.join(cwd, "state_5.sqlite"), (db) => {
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
    db.prepare("INSERT INTO threads VALUES (?, ?)").run(
      sessionRef,
      NodePath.join(cwd, "sessions", `rollout-2026-11-12T01-23-45-${sessionRef}.jsonl`),
    );
  });
  populate(codex, (db) => {
    db.exec(`
      CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_id TEXT,
        rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT,
        PRIMARY KEY (thread_id, turn_id, item_id));
      CREATE UNIQUE INDEX idx_thread_items_page ON thread_items(thread_id, rollout_ordinal);
    `);
    const add = db.prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < messages; i++) {
      const item =
        i % 2 === 0
          ? { type: "userMessage", id: "r" + i, content: [block(i)] }
          : { type: "agentMessage", id: "r" + i, text: body(i) };
      add.run(sessionRef, "turn" + Math.floor(i / 2), "r" + i, i, start + i, JSON.stringify(item));
    }
  });

  const opencode = NodePath.join(cwd, "opencode", "opencode.db");
  NodeFS.mkdirSync(NodePath.dirname(opencode));
  populate(opencode, (db) => {
    db.exec(`
      CREATE TABLE session_v2(id TEXT PRIMARY KEY, revert TEXT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, time_created INTEGER, type TEXT, data TEXT);
      CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message(session_id, seq);
      CREATE TABLE session_part(session_id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, data TEXT, PRIMARY KEY(message_id, ordinal));
      CREATE INDEX session_part_session_message_idx ON session_part(session_id, message_id, ordinal);
    `);
    db.prepare("INSERT INTO session_v2 VALUES (?, NULL)").run(sessionRef);
    const add = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)");
    const part = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?)");
    for (let i = 0; i < messages; i++) {
      const data = i % 2 === 0 ? { text: body(i) } : { content: [] };
      add.run("r" + i, sessionRef, i, start + i, role(i), JSON.stringify(data));
      if (i % 2 === 1) {
        part.run(
          sessionRef,
          "r" + i,
          0,
          "reasoning",
          JSON.stringify({ type: "reasoning", text: "must stay hidden" }),
        );
        part.run(sessionRef, "r" + i, 1, "text", JSON.stringify(block(i)));
      }
    }
  });
  return [
    [CLAUDE_HARNESS, claude, spec],
    [PI_HARNESS, pi, { ...spec, sessionRef: pi }],
    [CODEX_HARNESS, codex, spec],
    [OPENCODE_HARNESS, opencode, spec],
  ];
}

const ms = (value) => Number(value.toFixed(3));

async function measure(harness, file, spec) {
  const read = (before) => runPromise(harness.history(spec, before));
  const at = performance.now();
  const first = await read();
  const firstMs = ms(performance.now() - at);
  NodeAssert.equal(first.warning, undefined);
  NodeAssert.equal(first.items.length, 64);
  NodeAssert.equal(first.items.at(-1).text, body(messages - 1));

  for (let i = 0; i < warmups; i++) await read();
  const samplesMs = [];
  const cpu = process.cpuUsage();
  for (let i = 0; i < samples; i++) {
    const t = performance.now();
    const snapshot = await read();
    samplesMs.push(ms(performance.now() - t));
    NodeAssert.equal(snapshot.items.length, first.items.length);
    NodeAssert.equal(snapshot.warning, undefined);
  }
  const use = process.cpuUsage(cpu);
  const sorted = samplesMs.toSorted((a, b) => a - b);
  const quantile = (q) => sorted[Math.ceil(samples * q) - 1];

  // Verify every position, role, timestamp and text, separately from the timer.
  let before;
  let next = messages;
  let pages = 0;
  do {
    const page = await read(before);
    NodeAssert.equal(page.warning, undefined);
    NodeAssert.ok(++pages <= messages, "Cursor did not converge");
    for (const item of page.items.toReversed()) {
      next--;
      NodeAssert.equal(item.kind, role(next));
      NodeAssert.equal(item.text, body(next));
      NodeAssert.equal(item.at, start + next);
    }
    before = page.before;
  } while (before !== undefined);
  NodeAssert.equal(next, 0);
  return {
    harness: harness.name,
    fileBytes: NodeFS.statSync(file).size,
    verifiedPages: pages,
    firstMs,
    p50Ms: quantile(0.5),
    p95Ms: quantile(0.95),
    maxMs: quantile(1),
    cpuMsPerRead: ms((use.user + use.system) / 1000 / samples),
    samplesMs,
  };
}

const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-history-"));
try {
  const results = [];
  for (const fixture of fixtures(scratch)) results.push(await measure(...fixture));
  console.log(
    JSON.stringify(
      {
        node: process.version,
        messages,
        warmups,
        samples,
        results,
      },
      null,
      2,
    ),
  );
} finally {
  NodeFS.rmSync(scratch, { recursive: true, force: true });
}
