/**
 * What regent reads from a Claude transcript's tail for an attached TUI (ticket #10): whether
 * the user stopped the last turn, and who started each prompt. The rows are shaped as Claude Code
 * 2.1.333 writes them (live probe on Haiku, recorded in the ticket's PR).
 */
import { describe, expect, it } from "@effect/vitest";
import { promptOrigins, endsWithUserInterrupt } from "../src/claude/transcript.ts";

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
