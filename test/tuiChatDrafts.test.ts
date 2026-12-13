import { describe, expect, it } from "@effect/vitest";
import { makeDrafts } from "../src/tui/chatDrafts.ts";
import { pasteDraft } from "../src/tui/chatEditor.ts";
import type { ChatSource } from "../src/tui/chatSource.ts";
import { err, ok, type Status } from "../src/tui/statusLine.ts";

describe("Chat drafts and ambiguous delivery", () => {
  it("keeps a pending command across visits and retries it once with the same identity", async () => {
    const drafts = makeDrafts();
    const pending = Promise.withResolvers<Status>();
    const runs: number[] = [];
    let commands = 0;
    const prepare: ChatSource["prepare"] = () => {
      const id = ++commands;
      return async () => {
        runs.push(id);
        return runs.length === 1 ? pending.promise : ok("Sent");
      };
    };
    const send = () =>
      drafts.submit("field", { prepare }, "thread", { kind: "message", body: "Hello" });
    drafts.edit("field", (d) => pasteDraft(d, "Hello"));
    const first = send();
    drafts.edit("field", (d) => pasteDraft(d, " twice"));
    expect(await send()).toBeUndefined();
    expect(runs).toEqual([1]);
    pending.reject(new Error("connection closed"));
    expect(await first).toMatchObject({ kind: "err", uncertain: true });
    expect(drafts.get("field").draft.text).toBe("Hello");
    expect(await send()).toMatchObject({ kind: "ok" });
    expect(runs).toEqual([1, 1]);
    expect(drafts.get("field").draft.text).toBe("");
    expect(drafts.get("field").draft.undo).toEqual([]);
  });

  it("starts a fresh command for a different answer or after a definite refusal", async () => {
    const drafts = makeDrafts();
    const issued: string[] = [];
    const prepare: ChatSource["prepare"] = (_, submission) => {
      if (submission.kind !== "question") throw new Error("Expected a Question");
      issued.push(submission.answer);
      const n = issued.length;
      return async () =>
        n === 1
          ? { ...err("Uncertain"), uncertain: true }
          : n === 2
            ? err("Refused")
            : ok("Answered");
    };
    const send = (answer: string) =>
      drafts.submit("question", { prepare }, "thread", {
        kind: "question",
        questionId: "q",
        answer,
      });
    drafts.edit("message", (d) => pasteDraft(d, "a separate draft"));
    drafts.edit("question", (d) => pasteDraft(d, "A"));
    await send("A");
    drafts.edit("question", (d) => pasteDraft(d, "B"));
    await send("AB");
    expect(drafts.get("question").draft.text).toBe("AB");
    await send("AB");
    expect(issued).toEqual(["A", "AB", "AB"]);
    expect(drafts.get("message").draft.text).toBe("a separate draft");
  });
});
