/**
 * What regent reads from a Claude transcript's tail for an attached TUI (ticket #10): whether
 * the user stopped the last turn, and who started each prompt. The rows are shaped as Claude Code
 * 2.1.333 writes them (live probe on Haiku, recorded in the ticket's PR).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes transcripts to files, as Claude Code does.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeClaudeHarness } from "../src/claude/harness.ts";
import {
  absorbedDeliveries,
  claudeTranscriptPath,
  endedTurn,
  endsWithUserInterrupt,
  promptOrigins,
} from "../src/claude/transcript.ts";

const meta = (type: string) => JSON.stringify({ type, sessionId: "s" });
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "user", promptId: "p1", message: { role: "user", content }, ...extra });
const assistant = (content: unknown) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content } });

describe("endsWithUserInterrupt", () => {
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, boolean]> = [
    [
      "Esc mid-tool: a rejected tool result, then the tool-use marker, then metadata",
      [
        user("Run find.", { turnOrigin: "human" }),
        assistant([{ type: "tool_use", name: "Bash" }]),
        user([{ type: "tool_result", content: "The user doesn't want to proceed" }]),
        meta("attachment"),
        user([{ type: "text", text: "[Request interrupted by user for tool use]" }]),
        meta("last-prompt"),
        meta("mode"),
        meta("permission-mode"),
      ],
      true,
    ],
    [
      "Esc while streaming text",
      [
        user("Write a story.", { turnOrigin: "human" }),
        assistant([{ type: "text", text: "Once upon" }]),
        user([{ type: "text", text: "[Request interrupted by user]" }]),
        meta("ai-title"),
      ],
      true,
    ],
    ["a marker given as a plain string", [user("[Request interrupted by user]\n")], true],
    [
      "closed mid-turn: the prompt and metadata, no marker",
      [user("Write a story.", { turnOrigin: "human" }), meta("last-prompt"), meta("cost-state")],
      false,
    ],
    [
      "Esc while thinking leaves no marker (turn spike 3b), so it reads as closed mid-turn",
      [user("Think hard.", { turnOrigin: "human" }), meta("api-request")],
      false,
    ],
    [
      "a completed turn",
      [user("Hi."), assistant([{ type: "text", text: "Hello." }]), meta("system")],
      false,
    ],
    [
      "a marker from an earlier turn",
      [
        user([{ type: "text", text: "[Request interrupted by user]" }]),
        user("Next prompt.", { turnOrigin: "human" }),
      ],
      false,
    ],
    ["an empty transcript", [], false],
    ["unparseable lines", ["{not json", ""], false],
  ];
  it.each(cases)("%s", (_name, lines, expected) => {
    expect(endsWithUserInterrupt(lines)).toBe(expected);
  });
});

describe("promptOrigins", () => {
  it("maps each prompt id to its first row's turnOrigin, skipping rows without one", () => {
    const lines = [
      user("Typed.", { promptId: "typed", turnOrigin: "human" }),
      user([{ type: "tool_result", content: "x" }], { promptId: "typed" }),
      user('<channel source="regent">Hi</channel>', { promptId: "pushed", turnOrigin: "peer" }),
      user("Wake up.", { promptId: "scheduled", turnOrigin: "scheduled" }),
      user("No origin.", { promptId: "old" }),
      meta("mode"),
      "{broken",
    ];
    expect(promptOrigins(lines)).toEqual({
      typed: "human",
      pushed: "peer",
      scheduled: "scheduled",
    });
  });
});

describe("absorbedDeliveries", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-transcript-"));
  afterAll(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  let files = 0;
  const transcript = (lines: ReadonlyArray<string>) => {
    const path = NodePath.join(dir, `${files++}.jsonl`);
    NodeFS.writeFileSync(path, `${lines.join("\n")}\n`);
    return path;
  };
  // As Claude Code 2.1.337 wrote it when a channel push arrived mid-turn (#553): queued, then
  // taken in at the next tool result, with no user row, no prompt id, and no UserPromptSubmit.
  const queued = (prompt: string) =>
    JSON.stringify({
      type: "attachment",
      attachment: { type: "queued_command", prompt, origin: { kind: "channel" } },
      timestamp: "2026-12-04T20:32:36.312Z",
    });
  const pushed = (id: string) =>
    `<channel source="plugin:regent:regent" delivery_id="${id}">\nkid replied: Done.\n</channel>`;
  const toolResult = (promptId: string, content = "ok") =>
    user([{ type: "tool_result", content }], { promptId });

  it("lists the channel pushes the turn took in since it started, and nothing else", () => {
    const path = transcript([
      user("Earlier.", { promptId: "p1", turnOrigin: "human" }),
      queued(pushed("earlier")),
      toolResult("p1"),
      user("Refactor the parser.", { promptId: "p2", turnOrigin: "human" }),
      JSON.stringify({ type: "queue-operation", operation: "enqueue", content: pushed("d0") }),
      assistant([{ type: "tool_use", name: "Bash" }]),
      toolResult("p2"),
      queued(pushed("d1")),
      queued("Also fix the tests."),
      JSON.stringify({ type: "attachment", attachment: { type: "hook_success" } }),
      queued(pushed("d2")),
      "{broken",
    ]);
    expect([...absorbedDeliveries(path, "p2")].sort()).toEqual(["d1", "d2"]);
  });

  it("reads back past the last 2 MiB to a turn that started before them", () => {
    const output = "x".repeat(64 * 1024);
    const path = transcript([
      user("Earlier.", { promptId: "p1", turnOrigin: "human" }),
      queued(pushed("earlier")),
      user("Read every log.", { promptId: "p2", turnOrigin: "human" }),
      queued(pushed("d1")),
      ...Array.from({ length: 40 }, () => toolResult("p2", output)),
    ]);
    expect(NodeFS.statSync(path).size).toBeGreaterThan(2 * 1024 * 1024);
    expect(absorbedDeliveries(path, "p2")).toEqual(["d1"]);
  });

  it("reads the whole transcript of a session's first turn", () => {
    const path = transcript([
      user("First.", { promptId: "p1", turnOrigin: "human" }),
      queued(pushed("d1")),
    ]);
    expect(absorbedDeliveries(path, "p1")).toEqual(["d1"]);
    expect(absorbedDeliveries(NodePath.join(dir, "missing.jsonl"), "p1")).toEqual([]);
  });
});

describe("endedTurn", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-transcript-"));
  afterAll(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  let files = 0;
  const transcript = (lines: ReadonlyArray<string>) => {
    const path = NodePath.join(dir, `${files++}.jsonl`);
    NodeFS.writeFileSync(path, `${lines.join("\n")}\n`);
    return path;
  };
  // The rows Claude Code 2.1.337 writes once a turn's Stop hooks have run (#560).
  const turnEnd = [
    JSON.stringify({ type: "attachment", attachment: { type: "hook_success" } }),
    JSON.stringify({ type: "system", subtype: "stop_hook_summary", hookCount: 3 }),
    JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 3521 }),
  ];
  const pushed = (id: string) =>
    JSON.stringify({
      type: "attachment",
      attachment: {
        type: "queued_command",
        prompt: `<channel source="plugin:regent:regent" delivery_id="${id}">\nDone.\n</channel>`,
      },
    });

  it("reads a turn that ended: its last text, what it took in, and who typed it", () => {
    const path = transcript([
      user("Earlier.", { promptId: "p1", turnOrigin: "peer" }),
      assistant([{ type: "text", text: "Earlier reply." }]),
      ...turnEnd,
      user("Refactor the parser.", { promptId: "p2", turnOrigin: "human" }),
      assistant([{ type: "tool_use", name: "Bash" }]),
      user([{ type: "tool_result", content: "ok" }], { promptId: "p2" }),
      pushed("d1"),
      assistant([{ type: "text", text: "Refactored." }]),
      ...turnEnd,
      meta("last-prompt"),
    ]);
    expect(endedTurn(path, "p2")).toEqual({
      finalText: "Refactored.",
      read: ["d1"],
      origin: "human",
    });
  });

  it("reads nothing while the turn runs, after a later prompt, or for a missing file", () => {
    const running = transcript([
      user("Refactor the parser.", { promptId: "p2", turnOrigin: "human" }),
      assistant([{ type: "tool_use", name: "Bash" }]),
      user([{ type: "tool_result", content: "ok" }], { promptId: "p2" }),
    ]);
    expect(endedTurn(running, "p2")).toBeUndefined();
    // The next prompt's own report ends the turn, should it reach the daemon.
    const later = transcript([
      user("Refactor the parser.", { promptId: "p2", turnOrigin: "human" }),
      assistant([{ type: "text", text: "Refactored." }]),
      ...turnEnd,
      user("Now the tests.", { promptId: "p3", turnOrigin: "human" }),
    ]);
    expect(endedTurn(later, "p2")).toBeUndefined();
    // Esc writes the marker and runs no Stop hook.
    const stopped = transcript([
      user("Refactor the parser.", { promptId: "p2", turnOrigin: "human" }),
      user([{ type: "text", text: "[Request interrupted by user]" }], { promptId: "p2" }),
    ]);
    expect(endedTurn(stopped, "p2")).toBeUndefined();
    expect(endedTurn(NodePath.join(dir, "missing.jsonl"), "p2")).toBeUndefined();
  });
});

describe("claudeTranscriptPath", () => {
  it.effect(
    "finds the transcript under a relative CLAUDE_CONFIG_DIR, resolved against the Thread's cwd (#746)",
    () =>
      Effect.gen(function* () {
        const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-relconfig-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(cwd, { recursive: true, force: true })),
        );
        // Claude runs in the Thread's cwd and resolves the relative dir there, not in the Daemon's.
        const file = NodePath.join(
          cwd,
          "cfg",
          "projects",
          cwd.replace(/[^A-Za-z0-9]/g, "-"),
          "s.jsonl",
        );
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
        NodeFS.writeFileSync(file, "");
        const spec = { env: { CLAUDE_CONFIG_DIR: "cfg" }, cwd, sessionRef: "s" };
        expect(claudeTranscriptPath(spec.env, spec.cwd, spec.sessionRef)).toBe(file);
        const sessionExists = makeClaudeHarness().attach?.sessionExists;
        expect(sessionExists === undefined ? undefined : yield* sessionExists(spec)).toBe(true);
      }).pipe(Effect.scoped),
  );
});
