/**
 * The sender envelope (`src/headless/envelope.ts`), a pure function with cases worth tabulating
 * (#1, "Testing Decisions"). The socket-seam tests in `messaging.test.ts` cover it end to end.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  type EnvelopeMessage,
  type EnvelopeRequest,
  formatHeadline,
  formatPrompt,
  formatSkill,
} from "../src/headless/envelope.ts";

const senders = new Map([["t-a", { project: "alpha", name: "a" }]]);

describe("the sender envelope", () => {
  it("leaves one Message from the user as they wrote it", () => {
    expect(formatPrompt([{ sender: "human", body: "Go." }], senders, "alpha")).toBe("Go.");
  });

  it("names an agent sender, and the delivery mode when it is not queue", () => {
    expect(
      formatPrompt(
        [{ sender: "t-a", body: "Stop that.", requested_mode: "steer" }],
        senders,
        "alpha",
      ),
    ).toBe(
      '[regent: Thread "a" in project "alpha" (delivery mode steer) sent this Message, not the human. Answer it with regent_send to "a".]\n\nStop that.',
    );
  });

  it("leaves an agent's slash command as sent, so the harness parses it", () => {
    expect(formatPrompt([{ sender: "t-a", body: "/compact" }], senders, "alpha")).toBe("/compact");
  });

  it("addresses a sender in another project as project/name", () => {
    expect(formatPrompt([{ sender: "t-a", body: "hi" }], senders, "beta")).toContain(
      'regent_send to "alpha:a"',
    );
  });
});

describe("a Message settling could not account for (#413)", () => {
  it("says it may be a repeat, before the Message or after a leading slash command", () => {
    const repeat = (body: string) =>
      formatPrompt([{ sender: "human", body, possible_repeat: 1 }], senders, "alpha");
    expect(repeat("Open a PR.")).toMatch(
      /^\[regent: This Message may be a repeat\.[^\]]*\]\n\nOpen a PR\.$/,
    );
    expect(repeat("/compact")).toMatch(/^\/compact\n\n\[regent: This Message may be a repeat\./);
  });

  it("marks only the repeated one among several", () => {
    const prompt = formatPrompt(
      [
        { sender: "human", body: "Open a PR.", possible_repeat: 1 },
        { sender: "human", body: "Then rest." },
      ],
      senders,
      "alpha",
    );
    expect(prompt).toContain("[1] From the human (it may be a repeat:");
    expect(prompt).toContain("[2] From the human:\nThen rest.");
  });
});

describe("a Message that opens with a skill (#900)", () => {
  const mentions = JSON.stringify([{ kind: "skill", target: "review", start: 0, end: 7 }]);
  const skill = (message: Partial<EnvelopeMessage>) =>
    formatSkill(
      [{ sender: "human", body: "@review the diff", mentions, ...message }],
      senders,
      "alpha",
    );

  it("is the skill and the rest of the text, with regent's notes after it", () => {
    expect(skill({})).toEqual({ name: "review", args: "the diff" });
    expect(skill({ body: "@review" })).toEqual({ name: "review", args: "" });
    expect(skill({ possible_repeat: 1 })).toEqual({
      name: "review",
      args: expect.stringMatching(/^the diff\n\n\[regent: This Message may be a repeat\./),
    });
  });

  it("keeps a path selected in its arguments as the path its harness reads", () => {
    const withPath = JSON.stringify([
      { kind: "skill", target: "review", start: 0, end: 7 },
      { kind: "file", target: "src/a.ts", start: 8, end: 17 },
    ]);
    const expected = { name: "review", args: "`src/a.ts` now" };
    expect(skill({ body: "@review @src/a.ts now", mentions: withPath })).toEqual(expected);
    const indented = JSON.stringify([
      { kind: "skill", target: "review", start: 2, end: 9 },
      { kind: "file", target: "src/a.ts", start: 10, end: 19 },
    ]);
    expect(skill({ body: "  @review @src/a.ts now", mentions: indented })).toEqual(expected);
  });

  it("stays whole as text when its author selected several skills", () => {
    const several = JSON.stringify([
      { kind: "skill", target: "review", start: 0, end: 7 },
      { kind: "skill", target: "tdd", start: 12, end: 16 },
    ]);
    expect(skill({ body: "@review and @tdd it", mentions: several })).toBeUndefined();
  });

  it("stays as text, with the skill's file, when its harness has several of that name", () => {
    const path = "/skills/b/SKILL.md";
    const ambiguous = JSON.stringify([{ kind: "skill", target: "review", path, start: 0, end: 7 }]);
    expect(skill({ mentions: ambiguous })).toBeUndefined();
    expect(
      formatPrompt(
        [{ sender: "human", body: "@review the diff", mentions: ambiguous }],
        senders,
        "alpha",
      ),
    ).toContain(path);
  });

  it("is no skill when its author selected none", () => {
    expect(skill({ mentions: null })).toBeUndefined();
  });
});

describe("the inline cap on Replies (#49, #145)", () => {
  const ending = (requestId: string, body: string) => ({
    sender: "t-a",
    body,
    request_id: requestId,
    request_part: "ending" as const,
  });
  const requests = new Map(
    ["r-1", "r-2", "r-3"].map((id) => [
      id,
      { request_id: id, task: `Task ${id}.`, state: "replied" as const },
    ]),
  );

  // Each ending is one character repeated; `kept` is how many of them the prompt inlines, or
  // "whole" when it is not cut.
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly endings: ReadonlyArray<{ readonly char: string; readonly count: number }>;
    readonly kept: ReadonlyArray<number | "whole">;
  }> = [
    { name: "one short ending", endings: [{ char: "a", count: 5 }], kept: ["whole"] },
    { name: "one long ending", endings: [{ char: "a", count: 20_000 }], kept: [16_000] },
    {
      name: "several short endings",
      endings: [
        { char: "a", count: 1_000 },
        { char: "b", count: 2_000 },
        { char: "c", count: 3_000 },
      ],
      kept: ["whole", "whole", "whole"],
    },
    {
      name: "several endings that fill the budget exactly",
      endings: [
        { char: "a", count: 10_000 },
        { char: "b", count: 6_000 },
      ],
      kept: ["whole", "whole"],
    },
    {
      name: "one long ending first, among short ones",
      endings: [
        { char: "a", count: 20_000 },
        { char: "b", count: 1_000 },
        { char: "c", count: 1_000 },
      ],
      kept: [14_000, "whole", "whole"],
    },
    {
      name: "all long endings",
      endings: [
        { char: "a", count: 10_000 },
        { char: "b", count: 10_000 },
      ],
      kept: [8_000, 8_000],
    },
    {
      name: "a shorter ending's unused share going to the longer ones",
      endings: [
        { char: "a", count: 9_000 },
        { char: "b", count: 3_000 },
        { char: "c", count: 9_000 },
      ],
      kept: [6_500, "whole", 6_500],
    },
    {
      name: "a multi-byte ending alone",
      endings: [{ char: "é", count: 10_000 }],
      kept: [8_000],
    },
    {
      // 7,999 bytes leave 8,001 for the 2-byte characters: the cut falls inside one.
      name: "multi-byte text at the cut",
      endings: [
        { char: "é", count: 5_000 },
        { char: "b", count: 7_999 },
      ],
      kept: [4_000, "whole"],
    },
  ];

  it.each(cases)("inlines $name fairly", ({ endings, kept }) => {
    const prompt = formatPrompt(
      endings.map(({ char, count }, index) => ending(`r-${index + 1}`, char.repeat(count))),
      senders,
      "alpha",
      requests,
    );
    expect(prompt).not.toContain("\uFFFD");
    endings.forEach(({ char, count }, index) => {
      const expected = kept[index]!;
      const pointer = `regent_request with request_id r-${index + 1}.`;
      if (expected === "whole") {
        expect(prompt).toContain(char.repeat(count));
        expect(prompt).not.toContain(pointer);
      } else {
        expect(prompt).toContain(`${char.repeat(expected)}\n\n[regent: Truncated`);
        expect(prompt).not.toContain(char.repeat(expected + 1));
        expect(prompt).toContain(pointer);
      }
    });
  });

  it("tells a lone cut ending the budget, as before", () => {
    expect(formatPrompt([ending("r-1", "x".repeat(20_000))], senders, "alpha", requests)).toMatch(
      /\n\n\[regent: Truncated: this is 20000 bytes, and one delivery inlines at most 16000 bytes of Request outcomes\. Read the rest with regent_request with request_id r-1\.\]$/,
    );
  });

  it("tells a cut ending that the budget is shared", () => {
    expect(
      formatPrompt(
        [ending("r-1", "x".repeat(20_000)), ending("r-2", "Done.")],
        senders,
        "alpha",
        requests,
      ),
    ).toContain(
      "[regent: Truncated: this is 20000 bytes, and one delivery inlines at most 16000 bytes of Request outcomes, shared by the 2 in it. Read the rest with regent_request with request_id r-1.]",
    );
  });

  it("leaves a short Reply whole", () => {
    expect(formatPrompt([ending("r-1", "Done.")], senders, "alpha", requests)).toMatch(
      /Its Reply follows\.\]\n\nDone\.$/,
    );
  });
});

describe("a complete all batch (#147)", () => {
  const batch = { batch_id: "batch-1", size: 3 };
  const request = (requestId: string, task: string) =>
    [requestId, { request_id: requestId, task, state: "replied" as const, batch }] as const;
  const requests = new Map([request("r-1", "Task one."), request("r-2", "Task two.")]);
  const ending = (requestId: string, body: string) => ({
    sender: "t-a",
    body,
    request_id: requestId,
    request_part: "ending" as const,
  });

  it("names the batch above its endings, and how many of them follow", () => {
    expect(
      formatPrompt(
        [ending("r-1", "One."), { sender: "human", body: "Also." }, ending("r-2", "Two.")],
        senders,
        "alpha",
        requests,
      ),
    ).toBe(
      [
        "3 Messages arrived while you were working. Read them all before you answer.",
        "[regent: Your batch batch-1 is complete: all 3 of its Requests have ended. 2 endings follow; you already know how the other 1 ended.]",
        '[1] [regent: Thread "a" replied to your Request r-1 ("Task one."). Its Reply follows.]\nOne.',
        "[2] From the human:\nAlso.",
        '[3] [regent: Thread "a" replied to your Request r-2 ("Task two."). Its Reply follows.]\nTwo.',
      ].join("\n\n"),
    );
  });

  it("puts the batch line before a lone ending's note", () => {
    expect(formatPrompt([ending("r-1", "One.")], senders, "alpha", requests)).toBe(
      '[regent: Your batch batch-1 is complete: all 3 of its Requests have ended. 1 ending follows; you already know how the other 2 ended.]\n[regent: Thread "a" replied to your Request r-1 ("Task one."). Its Reply follows.]\n\nOne.',
    );
  });
});

// #504: Claude Code shows a channel Message as `← regent: <first line>`, so an attached Claude
// Thread's delivery opens with a headline written for a person.
describe("the headline of a delivery (#504)", () => {
  const people = new Map([
    ["t-touch", { project: "alpha", name: "touchups" }],
    ["t-lead", { project: "alpha", name: "lead" }],
    ["t-router", { project: "alpha", name: "router" }],
    ["t-fork", { project: "alpha", name: "skills-fork" }],
    ["t-std", { project: "alpha", name: "review-standards" }],
    ["t-spec", { project: "alpha", name: "review-spec" }],
    ["t-far", { project: "beta", name: "far" }],
    ["t-me", { project: "alpha", name: "me", self: true }],
  ]);
  const task = "Four small follow-ups from #499.\nThe details.";
  const createChild = (
    id: string,
    state: "open" | "replied" | "failed" | "cancelled",
    extra: object = {},
  ) => [id, { request_id: id, task, state, ...extra }] as const;
  const question = (id: string, state: "open" | "replied" | "cancelled") =>
    [id, { request_id: id, kind: "question" as const, task: "Which branch?", state }] as const;
  const batch = { batch_id: "batch-9", size: 2 };
  const requests = new Map<string, EnvelopeRequest>([
    createChild("r-replied", "replied"),
    createChild("r-failed", "failed", { ended_by: "t-touch" }),
    createChild("r-lost", "failed", { ended_by: "regent" }),
    createChild("r-cancelled", "cancelled", { ended_by: "human" }),
    createChild("r-open", "open"),
    createChild("r-std", "replied", { batch }),
    createChild("r-spec", "failed", { batch, ended_by: "t-spec" }),
    question("q-open", "open"),
    question("q-replied", "replied"),
    question("q-cancelled", "cancelled"),
  ]);
  const ending = (sender: string, requestId: string, body: string) => ({
    sender,
    body,
    request_id: requestId,
    request_part: "ending" as const,
  });
  const asking = (sender: string, requestId: string, body: string) => ({
    sender,
    body,
    request_id: requestId,
    request_part: "request" as const,
  });
  const headline = (messages: ReadonlyArray<EnvelopeMessage>, project = "alpha") =>
    formatHeadline(messages, people, project, requests);

  it.each<{
    readonly name: string;
    readonly messages: ReadonlyArray<EnvelopeMessage>;
    readonly headline: string | undefined;
  }>([
    {
      name: "a Reply, with its first line",
      messages: [ending("t-touch", "r-replied", "PR #502 is up; all CI checks pass.\n\nDetails.")],
      headline: "touchups replied: PR #502 is up; all CI checks pass.",
    },
    {
      name: "a Request its responder failed, with the task and why",
      messages: [ending("t-touch", "r-failed", "The branch is gone.\n\nLast message: …")],
      headline: 'touchups failed "Four small follow-ups from #499.": The branch is gone.',
    },
    {
      name: "a Request regent failed",
      messages: [ending("t-touch", "r-lost", "Its Thread was archived.")],
      headline:
        'request to touchups failed "Four small follow-ups from #499.": Its Thread was archived.',
    },
    {
      name: "a cancelled Request",
      messages: [ending("t-touch", "r-cancelled", "")],
      headline: 'request to touchups cancelled: "Four small follow-ups from #499."',
    },
    {
      name: "a Request to the recipient",
      messages: [asking("t-lead", "r-open", "Fork the Matt Pocock skills.\nThen the rest.")],
      headline: "lead sent a Request: Fork the Matt Pocock skills.",
    },
    {
      name: "the human's Request",
      messages: [asking("human", "r-open", "Fork the Matt Pocock skills.")],
      headline: "human sent a Request: Fork the Matt Pocock skills.",
    },
    {
      name: "a Message",
      messages: [{ sender: "t-fork", body: "How the pi reviewers went.\n\nWell." }],
      headline: "skills-fork: How the pi reviewers went.",
    },
    {
      name: "a Message from another project, as project/name",
      messages: [{ sender: "t-far", body: "Hello." }],
      headline: "beta:far: Hello.",
    },
    {
      name: "a Message the recipient sent itself",
      messages: [{ sender: "t-me", body: "Check CI." }],
      headline: "note to self: Check CI.",
    },
    {
      name: "a Message from the human's hook",
      messages: [{ sender: "hook:lint", body: "Lint failed." }],
      headline: "hook lint: Lint failed.",
    },
    {
      name: "a question",
      messages: [asking("t-router", "q-open", "Which branch?")],
      headline: "router asks: Which branch?",
    },
    {
      name: "an answer",
      messages: [ending("t-lead", "q-replied", "main.\n\nBecause.")],
      headline: "lead answered: main.",
    },
    {
      name: "a cancelled question",
      messages: [ending("human", "q-cancelled", "")],
      headline: 'question cancelled: "Which branch?"',
    },
    {
      name: "a complete batch",
      messages: [ending("t-std", "r-std", "Fine."), ending("t-spec", "r-spec", "No spec.")],
      headline: "batch complete: review-standards replied, review-spec failed",
    },
    {
      name: "several Messages",
      messages: [
        ending("t-touch", "r-replied", "Done."),
        asking("t-router", "q-open", "Which branch?"),
        { sender: "t-fork", body: "FYI." },
        { sender: "human", body: "Also." },
        { sender: "t-me", body: "Check CI." },
      ],
      headline:
        "5 messages: touchups replied, router asks, skills-fork wrote, human wrote, you wrote earlier",
    },
    {
      name: "a Reply with no text, with no trailing colon",
      messages: [ending("t-touch", "r-replied", "")],
      headline: "touchups replied",
    },
    {
      name: "no headline for one Message the human typed",
      messages: [{ sender: "human", body: "Go." }],
      headline: undefined,
    },
    {
      name: "regent's continuation, without its note's brackets",
      messages: [
        {
          sender: "regent",
          body: "[regent: The human attached to this session.]\n\nContinue where you left off.",
        },
      ],
      headline: "The human attached to this session.",
    },
    {
      name: "a lone ending of a complete batch, the rest cancelled by the recipient",
      messages: [ending("t-std", "r-std", "Fine.")],
      headline: "batch complete: review-standards replied",
    },
    {
      name: "several, naming a Request someone else ended by the Request, not its responder",
      messages: [
        ending("t-touch", "r-cancelled", ""),
        ending("t-touch", "r-lost", "Archived."),
        ending("human", "q-cancelled", ""),
      ],
      headline:
        "3 messages: request to touchups cancelled, request to touchups failed, question cancelled",
    },
  ])("gives $name", ({ messages, headline: expected }) => {
    expect(headline(messages)).toBe(expected);
  });

  it("names several who ended a batch the same way together", () => {
    const three = new Map(
      ["r-x", "r-y", "r-z"].map((id) => [
        id,
        { request_id: id, task, state: "replied" as const, batch: { batch_id: "b", size: 3 } },
      ]),
    );
    expect(
      formatHeadline(
        [
          ending("t-std", "r-x", "A."),
          ending("t-spec", "r-y", "B."),
          ending("t-touch", "r-z", "C."),
        ],
        people,
        "alpha",
        three,
      ),
    ).toBe("batch complete: review-standards, review-spec, and touchups replied");
  });

  it("names no Request or batch id", () => {
    const all = [...requests.keys(), "batch-9"];
    const lines = [
      headline([ending("t-touch", "r-replied", "Done.")]),
      headline([ending("t-touch", "r-failed", "Why.")]),
      headline([ending("t-std", "r-std", "A."), ending("t-spec", "r-spec", "B.")]),
      headline([asking("t-router", "q-open", "Which branch?")]),
    ];
    for (const line of lines) for (const id of all) expect(line).not.toContain(id);
  });

  it("is one line", () => {
    expect(headline([{ sender: "t-fork", body: "\n\n  First.\nSecond." }])).toBe(
      "skills-fork: First.",
    );
  });
});
