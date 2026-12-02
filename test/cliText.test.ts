/**
 * The CLI's public text (#135). Help is read from the generated CLI reference, which
 * `vp run docs:cli:check` keeps identical to every command's `--help`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads the generated reference pages.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { formatAttentionItem } from "../src/cli/attention.ts";
import { partyNamer } from "../src/cli/shellIdentity.ts";
import { answerRefusal, formatDelegate, formatPeek } from "../src/cli/threads.ts";
import { NoSuchQuestion, WrongSpeaker } from "../src/client/Verbs.ts";
import type { DelegatedChild } from "../src/threads/operations.ts";

const REFERENCE = NodePath.resolve(import.meta.dirname, "../docs/user/reference/cli");
const pages = NodeFS.readdirSync(REFERENCE)
  .filter((file) => file.endsWith(".md"))
  .map((file) => ({ file, text: NodeFS.readFileSync(NodePath.join(REFERENCE, file), "utf8") }));

const HUMAN_SHELL = {};
const AGENT_SHELL = { REGENT_THREAD: "t1", REGENT_TOKEN: "x", CLAUDE_CODE_SESSION_ID: "s1" };

describe("CLI help", () => {
  it("never names Ben: the user is you", () => {
    expect(pages.length).toBeGreaterThan(1);
    for (const { file, text } of pages) {
      expect(text.match(/.*\bben\b.*/gi) ?? [], file).toEqual([]);
    }
  });

  it("states the default of every switch, since help prints none", () => {
    // A command page's flag rows: | `--name` | value | description |. A switch has no value.
    for (const { file, text } of pages.filter((page) => page.file !== "index.md")) {
      const switches = text
        .split("\n")
        .filter((line) => /^\| `--[a-z-]+` \| {2}\| /.test(line))
        .filter((line) => !/default/i.test(line));
      expect(switches, file).toEqual([]);
    }
  });
});

describe("naming the human in output", () => {
  it("is you in your shell, and the human in an agent's, so the agent never reads it as itself", () => {
    expect(partyNamer(HUMAN_SHELL)("ben")).toBe("you");
    expect(partyNamer(AGENT_SHELL)("ben")).toBe("the human");
    expect(partyNamer({ REGENT_THREAD: "t1" })("ben")).toBe("the human");
    expect(partyNamer(HUMAN_SHELL)("app/reviewer")).toBe("app/reviewer");
  });

  it("names Peek's senders and turn origins that way, and agents by their Thread", () => {
    const at = "2026-12-01T10:00:00.000Z";
    const message = (sender: string) =>
      formatPeek(
        { type: "message", at, sender, body: "Hi.\nMore.", outcome: "woke" },
        partyNamer(HUMAN_SHELL),
      );
    expect(message("ben")).toBe("10:00:00 Message from you (woke): Hi.");
    expect(message("app/reviewer")).toBe("10:00:00 Message from app/reviewer (woke): Hi.");
    expect(
      formatPeek(
        { type: "message", at, sender: "ben", body: "Hi.", outcome: "woke" },
        partyNamer(AGENT_SHELL),
      ),
    ).toBe("10:00:00 Message from the human (woke): Hi.");
    expect(formatPeek({ type: "turn-started", at, origin: "ben" }, partyNamer(HUMAN_SHELL))).toBe(
      "10:00:00 turn started (you)",
    );
  });

  it("lists a Message to you in `regent attention` as a message", () => {
    const line = formatAttentionItem({
      id: "a1",
      kind: "message-to-ben",
      threadId: "t1",
      thread: "app/reviewer",
      summary: "app/reviewer sent you a Message.",
      hint: "Read it with `regent inbox`.",
      createdAt: "2026-12-01T10:00:00.000Z",
      resolvedAt: "2026-12-01T10:05:00.000Z",
      resolution: "You read the Message.",
    });
    expect(line).not.toMatch(/\bben\b/i);
    expect(line.split("\n")[0]).toBe(
      "2026-12-01T10:00:00.000Z  message  app/reviewer  (resolved 2026-12-01T10:05:00.000Z: You read the Message.)",
    );
  });
});

describe("regent delegate's text", () => {
  /** A Child with the fields the text reads; the rest of its Thread view is never printed. */
  const child = (name: string) =>
    ({
      thread: {
        id: `thread-${name}`,
        project: "app",
        name,
        role: "general",
        harness: "pi",
        model: "m",
        permissionMode: "auto",
      },
      requestId: `request-${name}`,
      workspace: {
        path: "/app",
        isolation: "shared",
        provider: "shared",
        branch: null,
        state: "ready",
      },
    }) as unknown as DelegatedChild;
  const batch = (wake: "each" | "all") => ({
    status: "started" as const,
    batchId: "batch-1",
    wake,
    children: [child("a"), { failed: "Could not create the Workspace for app/b: no disk." }],
    next: "",
  });

  it("lists every target, a failed one with why, and says how each policy's Replies come", () => {
    const all = formatDelegate(batch("all"), "ben").split("\n");
    expect(all[0]).toBe("Batch batch-1 (wake all):");
    expect(all[1]).toContain("Delegated Request request-a to app/a");
    expect(all[3]).toBe("Failed: Could not create the Workspace for app/b: no disk.");
    expect(all[4]).toBe(
      "The Replies come to your Inbox (`regent inbox`) together, once every Request has ended. `regent requests` lists open Requests.",
    );
    expect(formatDelegate(batch("all"), "parent").split("\n")[4]).toBe(
      "The Replies go to its Parent together, once every Request has ended. `regent requests` lists open Requests.",
    );
    expect(formatDelegate(batch("each"), "ben").split("\n")[4]).toBe(
      "Each Reply comes to your Inbox (`regent inbox`) as it comes. `regent requests` lists open Requests.",
    );
    expect(formatDelegate(batch("each"), "parent").split("\n")[4]).toBe(
      "Each Reply goes to its Parent as it comes. `regent requests` lists open Requests.",
    );
  });
});

describe("regent answer's refusals", () => {
  it("words a reference to something other than a Question as the Daemon's rejection", () => {
    const refusal = answerRefusal(HUMAN_SHELL, new NoSuchQuestion({ reference: "request-1" }));
    expect(refusal).toMatchObject({
      _tag: "CallFailed",
      error: { code: "rejected", message: "No Question request-1." },
    });
  });

  it("words a Hook's refusal as any Ben-only command's in its shell", () => {
    const refusal = answerRefusal(
      { REGENT_HOOK_CREDENTIAL: "c" },
      new WrongSpeaker({ verb: "answer a Question", speaker: "hook" }),
    );
    expect(refusal._tag).toBe("AgentShellRefused");
    expect(refusal.message).toContain(
      "Only the human can answer a Question, from their own shell.",
    );
  });
});
