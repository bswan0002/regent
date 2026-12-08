/**
 * The CLI's public text (#135). Help is read from the generated CLI reference, which
 * `vp run docs:cli:check` keeps identical to every command's `--help`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads the generated reference pages.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { formatAttentionItem, inboxEntries } from "../src/cli/inbox.ts";
import { partyNamer } from "../src/cli/shellIdentity.ts";
import { answerRefusal, formatDelegate, formatPeek, formatTurn } from "../src/cli/threads.ts";
import { NoSuchQuestion } from "../src/client/Verbs.ts";
import type { DelegatedChild } from "../src/threads/operations.ts";

// The CLI prints local times. This file pins this worker's zone, so its expected text reads the
// same anywhere. Only this file: a zone set for the whole run reaches the live tests' Daemons and
// TUIs, and then their attached turns fail (#485).
process.env["TZ"] = "UTC";

const REFERENCE = NodePath.resolve(import.meta.dirname, "../docs/user/reference/cli");
const pages = NodeFS.readdirSync(REFERENCE)
  .filter((file) => file.endsWith(".md"))
  .map((file) => ({ file, text: NodeFS.readFileSync(NodePath.join(REFERENCE, file), "utf8") }));

const HUMAN_SHELL = {};
const AGENT_SHELL = { REGENT_THREAD: "t1", REGENT_TOKEN: "x", CLAUDE_CODE_SESSION_ID: "s1" };

describe("CLI help", () => {
  it("never names the user: the user is you", () => {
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
    expect(partyNamer(HUMAN_SHELL)("human")).toBe("you");
    expect(partyNamer(AGENT_SHELL)("human")).toBe("the human");
    expect(partyNamer({ REGENT_THREAD: "t1" })("human")).toBe("the human");
    expect(partyNamer(HUMAN_SHELL)("app:reviewer")).toBe("app:reviewer");
  });

  it("names peek's senders and turn origins that way, and agents by their Thread", () => {
    const at = "2026-12-01T10:00:00.000Z";
    const message = (sender: string) =>
      formatPeek(
        { type: "message", at, sender, body: "Hi.\nMore.", outcome: "woke" },
        partyNamer(HUMAN_SHELL),
      );
    expect(message("human")).toBe("10:00:00 Message from you (woke): Hi.");
    expect(message("app:reviewer")).toBe("10:00:00 Message from app:reviewer (woke): Hi.");
    expect(
      formatPeek(
        { type: "message", at, sender: "human", body: "Hi.", outcome: "woke" },
        partyNamer(AGENT_SHELL),
      ),
    ).toBe("10:00:00 Message from the human (woke): Hi.");
    expect(formatPeek({ type: "turn-started", at, origin: "human" }, partyNamer(HUMAN_SHELL))).toBe(
      "10:00:00 turn started (you)",
    );
    // #765: who answered an approval or reset the Wake budget.
    const human = partyNamer(HUMAN_SHELL);
    expect(
      formatPeek(
        { type: "approval-answered", at, approvalId: "ab12cd34", decision: "allow", by: "t2" },
        human,
      ),
    ).toBe("10:00:00 approval ab12cd34 approved by t2");
    expect(formatPeek({ type: "wake-reset", at, by: "human" }, human)).toBe(
      "10:00:00 Wake budget reset by you",
    );
    expect(formatPeek({ type: "wake-reset", at }, human)).toBe("10:00:00 Wake budget reset");
  });

  it("prints an attention item under its kind, with its resolution once resolved", () => {
    const line = formatAttentionItem({
      id: "a1",
      kind: "message-to-human",
      threadId: "t1",
      thread: "app:reviewer",
      summary: "app:reviewer sent you a Message.",
      hint: "Read it with `regent inbox`.",
      createdAt: "2026-12-01T10:00:00.000Z",
      resolvedAt: "2026-12-01T10:05:00.000Z",
      resolution: "You read the Message.",
    });
    expect(line).not.toMatch(/\bben\b/i);
    expect(line.split("\n")[0]).toBe(
      "2026-12-01 10:00:00  message-to-human  app:reviewer  (resolved 2026-12-01 10:05:00: You read the Message.)",
    );
  });
});

describe("a failed turn's text (#420)", () => {
  const at = "2026-12-03T15:40:00.000Z";
  const failure = (resetsAt: string | null) => ({
    class: "usage-limit" as const,
    resetsAt,
    label: "rate_limit",
  });
  const party = partyNamer(HUMAN_SHELL);

  it("says why in peek, with the reset time the same day as the turn", () => {
    expect(
      formatPeek(
        { type: "turn-ended", at, outcome: "failed", failure: failure("2026-12-03T16:10:00.000Z") },
        party,
      ),
    ).toBe("15:40:00 turn failed: usage limit (rate_limit), resets 16:10");
    expect(
      formatPeek(
        {
          type: "turn-ended",
          at,
          outcome: "failed",
          finalText: "API Error: limit\nmore",
          failure: failure("2026-12-04T09:00:00.000Z"),
        },
        party,
      ),
    ).toBe(
      "15:40:00 turn failed: usage limit (rate_limit), resets 2026-12-04 09:00; API Error: limit",
    );
  });

  it("says why in regent show, and nothing more for a failure of unknown class", () => {
    const turn = {
      id: "t",
      origin: "regent" as const,
      status: "failed" as const,
      startedAt: at,
      endedAt: at,
      finalText: null,
    };
    expect(formatTurn({ ...turn, failure: failure(null) }, party)).toBe(
      `${at}  failed (regent): usage limit (rate_limit)`,
    );
    expect(
      formatTurn(
        {
          ...turn,
          finalText: "Gave up.",
          failure: { class: "unknown", resetsAt: null, label: null },
        },
        party,
      ),
    ).toBe(`${at}  failed (regent): Gave up.`);
    expect(
      formatTurn(
        { ...turn, failure: { class: "unknown", resetsAt: null, label: "unknown" } },
        party,
      ),
    ).toBe(`${at}  failed (regent)`);
  });
});

describe("a paused account's text (#421)", () => {
  it("says in peek's first line that the inbox waits for the account, until when", () => {
    const snapshot = {
      type: "snapshot" as const,
      thread: "alpha:a",
      turnState: "idle" as const,
      pid: null,
      inbox: [],
    };
    expect(formatPeek(snapshot, partyNamer(HUMAN_SHELL))).toBe(
      "Peeking at alpha:a: idle, no process, 0 in inbox. Ctrl-C stops.",
    );
    expect(
      formatPeek(
        {
          ...snapshot,
          paused: { account: "claude:/home/b/.claude", until: "2026-12-03T18:00:00.000Z" },
        },
        partyNamer(HUMAN_SHELL),
      ),
    ).toBe(
      "Peeking at alpha:a: idle, no process, 0 in inbox, which waits for account claude:/home/b/.claude, paused at its usage limit until 2026-12-03T18:00:00.000Z. Ctrl-C stops.",
    );
  });

  it.each([
    ["fallback", "until about 2026-12-03T18:00:00.000Z"],
    ["far", "with no automatic resume (it resets at 2026-12-03T18:00:00.000Z)"],
  ] as const)("says how a %s pause ends (#425)", (basis, ends) => {
    const paused = { account: "pi:/p:openai", until: "2026-12-03T18:00:00.000Z", basis };
    expect(
      formatPeek(
        { type: "snapshot", thread: "alpha:a", turnState: "idle", pid: null, inbox: [], paused },
        partyNamer(HUMAN_SHELL),
      ),
    ).toContain(`paused at its usage limit ${ends}. Ctrl-C stops.`);
  });
});

describe("regent delegate's text", () => {
  /** A child with the fields the text reads; the rest of its Thread view is never printed. */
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
    children: [child("a"), { failed: "Could not create the workspace for app:b: no disk." }],
    next: "",
  });

  it("lists every target, a failed one with why, and says how each policy's Replies come", () => {
    const all = formatDelegate(batch("all"), "you").split("\n");
    expect(all[0]).toBe("Batch batch-1 (wake all):");
    expect(all[1]).toContain("Delegated Request request-a to app:a");
    expect(all[3]).toBe("Failed: Could not create the workspace for app:b: no disk.");
    expect(all[4]).toBe(
      "The Replies come to your inbox (`regent inbox`) together, once every Request has ended. `regent requests` lists open Requests.",
    );
    const toLead = (wake: "each" | "all") => {
      const shown = batch(wake);
      return {
        ...shown,
        children: [
          { ...(shown.children[0] as DelegatedChild), replyTo: ["app:lead"] },
          shown.children[1]!,
        ],
      };
    };
    expect(formatDelegate(toLead("all"), "you").split("\n")[4]).toBe(
      "The Replies go to app:lead together, once every Request has ended. `regent requests` lists open Requests.",
    );
    expect(formatDelegate(batch("each"), "you").split("\n")[4]).toBe(
      "Each Reply comes to your inbox (`regent inbox`) as it comes. `regent requests` lists open Requests.",
    );
    expect(formatDelegate(batch("each"), "the human").split("\n")[4]).toBe(
      "Each Reply goes to the human's inbox (`regent inbox`) as it comes. `regent requests` lists open Requests.",
    );
  });
});

describe("regent answer's refusals", () => {
  it("words a reference to something other than a question as the daemon's rejection", () => {
    const refusal = answerRefusal(HUMAN_SHELL, new NoSuchQuestion({ reference: "request-1" }));
    expect(refusal).toMatchObject({
      _tag: "CallFailed",
      error: { code: "rejected", message: "No question request-1." },
    });
  });

  it("lists an unread Message whose item predates `human` as a Message, so reading it marks it read", () => {
    const item = (
      id: string,
      kind: "message-to-human" | "approval-pending" | "workspace-kept",
    ) => ({
      id,
      kind,
      threadId: "t1",
      thread: "app:w",
      summary: "s",
      hint: "h",
      createdAt: "2026-12-01T10:00:00.000Z",
      resolvedAt: null,
      resolution: null,
    });
    const message = {
      id: "human:c1",
      from: "app:w",
      fromThreadId: "t1",
      body: "hi",
      createdAt: "2026-12-01T10:00:00.000Z",
      readAt: null,
    };
    const entries = inboxEntries(
      [
        item("old:message-to-ben:ben:c1", "message-to-human"),
        item("x:approval:p1", "approval-pending"),
        item("x:workspace-kept:t1", "workspace-kept"),
      ],
      [message],
      false,
    );
    expect(entries.map(({ group, entry }) => `${group} ${entry.kind}`)).toEqual([
      "you attention",
      "you attention",
      "you message",
      "problems attention",
    ]);
    expect(entries[2]!.entry).toEqual({ kind: "message", message });
  });
});
