/**
 * An adapter of another build works while the protocol matches, so the daemon reads the reports of
 * an adapter from before #477, which named the user `ben`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { AdapterEventPayload } from "../src/adapters/adapterEvent.ts";

const decode = Schema.decodeUnknownSync(AdapterEventPayload);
const from = { threadId: "t1", token: "token", session: "s1" };
const ended = (abortedBy: string) => ({
  from,
  event: { type: "turn-ended", turnId: "turn-1", outcome: "interrupted", abortedBy, dropped: [] },
});

describe("an adapter's turn-ended report", () => {
  it("reads a turn the user stopped as stopped by the human, under either name", () => {
    expect(decode(ended("human")).event).toMatchObject({ abortedBy: "human" });
    expect(decode(ended("ben")).event).toMatchObject({ abortedBy: "human" });
    expect(decode(ended("regent")).event).toMatchObject({ abortedBy: "regent" });
  });

  it("refuses anyone else", () => {
    expect(() => decode(ended("someone"))).toThrow();
  });
});
