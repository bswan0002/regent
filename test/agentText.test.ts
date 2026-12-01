/**
 * Text only agents read never names Ben (#140): it says "the human", and teaches the address
 * `human`. The `regent/no-ben-in-copy` lint rule catches a literal that names Ben; this file
 * renders the text built from the stored `ben` id, which that rule cannot see.
 */
import { describe, expect, it } from "@effect/vitest";
import { agentInstructions, agentTools } from "../src/adapters/AgentLink.ts";
import { ASK_DENIED, PLAN_DENIED, permissionResult } from "../src/claude/ClaudeDriver.ts";
import { formatPrompt, type EnvelopeRequest } from "../src/headless/envelope.ts";

const NAMES_BEN = /.*\bben\b.*/gi;
const namesOf = (text: string) => text.match(NAMES_BEN) ?? [];

/** Every string in a value, depth first: a tool's description, schema, and guidance. */
const strings = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(strings)
      : typeof value === "object" && value !== null
        ? Object.values(value).flatMap(strings)
        : [];

describe("text only agents read", () => {
  it("teaches the address human in the tools and instructions of every Harness", () => {
    for (const subagentTool of ["Task", undefined]) {
      const text = [agentInstructions(subagentTool), ...strings(agentTools(subagentTool))];
      expect(text.flatMap(namesOf), String(subagentTool)).toEqual([]);
      expect(agentInstructions(subagentTool)).toContain(
        'Message the human with regent_send to "human"',
      );
    }
  });

  it("calls the human the human in every envelope of a Message, Request, or answer from them", () => {
    const senders = new Map([["t-a", { project: "alpha", name: "a" }]]);
    const requests = new Map<string, EnvelopeRequest>([
      ["r-1", { request_id: "r-1", kind: "delegate", task: "Fix it.", state: "open" }],
      ["q-1", { request_id: "q-1", kind: "question", task: "Which port?", state: "replied" }],
    ]);
    const fromHuman = { sender: "ben", body: "Go." };
    const prompts = [
      formatPrompt([fromHuman, fromHuman], senders, "alpha"),
      formatPrompt([{ sender: "t-a", body: "Hi." }, fromHuman], senders, "alpha"),
      formatPrompt([{ sender: "t-a", body: "Hi." }], senders, "alpha"),
      formatPrompt(
        [{ ...fromHuman, request_id: "r-1", request_part: "request" }],
        senders,
        "alpha",
        requests,
      ),
      formatPrompt(
        [{ ...fromHuman, request_id: "q-1", request_part: "ending" }],
        senders,
        "alpha",
        requests,
      ),
    ];
    expect(prompts.flatMap(namesOf)).toEqual([]);
    expect(prompts[0]).toBe(
      "2 Messages arrived while you were working. Read them all before you answer.\n\n[1] From the human:\nGo.\n\n[2] From the human:\nGo.",
    );
    expect(prompts[3]).toMatch(/^\[regent: the human delegated this Request \(r-1\)/);
    expect(prompts[4]).toMatch(/^\[regent: the human answered your Question q-1/);
  });

  it("calls the human the human when Claude's tool call or question is turned away", () => {
    const denied = permissionResult({
      toolName: "Write",
      toolInput: {},
      toolUseID: "toolu_1",
      suggestions: [],
      answer: { decision: "deny", reason: "No." },
    });
    expect([ASK_DENIED, PLAN_DENIED, ...strings(denied)].flatMap(namesOf)).toEqual([]);
  });
});
