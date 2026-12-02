/**
 * Per-target Workspace outcomes (#149): an isolated Workspace that cannot be made fails only its
 * own target. The Delegate result reports every target, the failed one's Request ends as failed,
 * and the rest of the Batch keeps working. Driven over the Daemon socket as the CLI and the
 * Adapters drive it, with real git in a temp repo and the scripted `command` provider.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Tests write a create script for the command provider.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { finishDelegate } from "../src/workspaces/awaitWorkspace.ts";
import { type DelegateFixture, piTurn, setupDelegate } from "./delegateFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { tempStateDir } from "./harness.ts";
import { eventually, settle, waitFor } from "./probe.ts";

/** Field `key` of a tool reply's `key: value` lines, every one. */
const fields = (text: string, key: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(- )?/, ""))
    .filter((line) => line.startsWith(`${key}: `))
    .map((line) => line.slice(key.length + 2));

/**
 * A Project whose `command` provider makes a worktree for every Child but `b`, whose create
 * exits 3 with a message on stderr.
 */
const failingB = Effect.gen(function* () {
  const bin = yield* tempStateDir;
  const create = NodePath.join(bin, "create.sh");
  NodeFS.writeFileSync(
    create,
    [
      "#!/bin/sh",
      'if [ "$REGENT_WORKSPACE_THREAD" = b ]; then echo "disk quota exceeded" >&2; exit 3; fi',
      'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2',
      'echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
    ].join("\n"),
    { mode: 0o755 },
  );
  return yield* setupDelegate({
    git: true,
    project: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "true"\n`,
  });
});

const FAILED_B = "Could not create the Workspace for alpha/b:";

/** A pi Thread with a live process and Adapter, idle after its first turn. */
const agent = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const thread = yield* fixture.regent.create(name);
    const process = yield* fixture.wake(fixture.pi, thread.id);
    const link = yield* fixture.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

/** A Child's fake pi process once its Request reached it. */
const childProcess = (fixture: DelegateFixture, name: string) =>
  Effect.gen(function* () {
    const child = yield* fixture.regent.show(name);
    const process = yield* fixture.processOf(fixture.pi, child.id);
    yield* waitFor(() => process.prompts.length === 1);
    return process;
  });

const TARGETS = ["a", "b", "c"].map((name) => ({
  task: `Task ${name}.`,
  name,
  isolation: "isolated" as const,
}));

describe("a Batch with an isolated Workspace that cannot be made", () => {
  it.effect("fails only that target, and the result reports every target", () =>
    Effect.gen(function* () {
      const fixture = yield* failingB;
      const lead = yield* agent(fixture, "lead");
      const reply = yield* lead.link.delegate({ targets: TARGETS });
      expect(reply.isError, reply.text).toBe(false);
      expect(fields(reply.text, "thread")).toEqual(["a", "c"]);
      const [failed] = fields(reply.text, "failed");
      expect(failed).toContain(FAILED_B);
      expect(failed).toContain("exited with code 3: disk quota exceeded");
      // Each entry in target order: a, then the failure, then c.
      const order = reply.text
        .split("\n")
        .filter((line) => line.startsWith("- "))
        .map((line) => line.slice(2).split(":")[0]);
      expect(order).toEqual(["thread", "failed", "thread"]);

      // The other two Children run; b leaves no live Thread.
      for (const name of ["a", "c"]) {
        const process = yield* childProcess(fixture, name);
        expect(process.prompts[0]).toContain(`Task ${name}.`);
      }
      expect((yield* fixture.regent.list()).map((thread) => thread.name).sort()).toEqual([
        "a",
        "c",
        "lead",
      ]);
      // b's Request is recorded as failed, with the reason.
      const batch = yield* fixture.regent.batch(fields(reply.text, "batch_id")[0]!);
      expect(batch.requests.map((request) => request.state)).toEqual(["open", "failed", "open"]);
      expect(batch.requests[1]!.outcome).toContain(FAILED_B);
    }).pipe(Effect.scoped),
  );

  it.effect("under all, completes with the two Replies, the failure named in the one prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* failingB;
      const lead = yield* agent(fixture, "lead");
      const reply = yield* lead.link.delegate({ targets: TARGETS });
      expect(fields(reply.text, "wake")).toEqual(["all"]);
      const batchId = fields(reply.text, "batch_id")[0]!;
      const [a, c] = (yield* Effect.forEach(["a", "c"], (name) => childProcess(fixture, name))) as [
        FakeProcess,
        FakeProcess,
      ];
      const before = lead.process.prompts.length;

      yield* piTurn(a, "Result A.");
      yield* settle;
      expect(lead.process.prompts).toHaveLength(before);

      yield* piTurn(c, "Result C.");
      yield* waitFor(() => lead.process.prompts.length === before + 1);
      const prompt = lead.process.prompts[before]!;
      expect(prompt).toContain(
        `[regent: Your Batch ${batchId} is complete: all 3 of its Requests have ended. Their endings follow.]`,
      );
      expect(prompt).toContain("Result A.");
      expect(prompt).toContain("Result C.");
      expect(prompt).toContain(`to Thread "b" ("Task b.") failed.`);
      expect(prompt).toContain(FAILED_B);
      yield* piTurn(lead.process, "All in.");
      yield* settle;
      expect(lead.process.prompts).toHaveLength(before + 1);
    }).pipe(Effect.scoped),
  );

  it.effect("under each, the failure Wakes nobody; each Reply Wakes the requester", () =>
    Effect.gen(function* () {
      const fixture = yield* failingB;
      const lead = yield* agent(fixture, "lead");
      const reply = yield* lead.link.delegate({ targets: TARGETS, wake: "each" });
      expect(reply.isError, reply.text).toBe(false);
      const [a] = (yield* Effect.forEach(["a", "c"], (name) => childProcess(fixture, name))) as [
        FakeProcess,
        FakeProcess,
      ];
      const before = lead.process.prompts.length;
      yield* settle;
      expect(lead.process.prompts).toHaveLength(before);

      yield* piTurn(a, "Result A.");
      yield* waitFor(() => lead.process.prompts.length === before + 1);
      expect(lead.process.prompts[before]).toContain("Result A.");
      expect(lead.process.prompts[before]).not.toContain(FAILED_B);
    }).pipe(Effect.scoped),
  );

  it.effect("a retried call returns the same outcomes and creates nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* failingB;
      const lead = yield* agent(fixture, "lead");
      const args = { targets: TARGETS, client_request_id: "fan-out-1" };
      const first = yield* lead.link.delegate(args);
      expect(first.isError, first.text).toBe(false);
      yield* Effect.forEach(["a", "c"], (name) => childProcess(fixture, name));
      const threads = (yield* fixture.regent.list()).map((thread) => thread.id).sort();
      const requests = yield* fixture.regent.requests(true);

      const again = yield* lead.link.delegate(args);
      expect(again).toEqual(first);
      expect((yield* fixture.regent.list()).map((thread) => thread.id).sort()).toEqual(threads);
      expect(yield* fixture.regent.requests(true)).toHaveLength(requests.length);
    }).pipe(Effect.scoped),
  );
});

describe("the human's Batch with an isolated Workspace that cannot be made", () => {
  it.effect("reports each target, and the all Batch's one item names the failure", () =>
    Effect.gen(function* () {
      const fixture = yield* failingB;
      const started = yield* fixture.regent.delegateBatch({ targets: TARGETS });
      const result = yield* finishDelegate(fixture.subscribe, started);
      if (!("children" in result)) throw new Error("Expected a Batch.");
      expect(
        result.children.map((child) => ("failed" in child ? "failed" : child.thread.name)),
      ).toEqual(["a", "failed", "c"]);
      const failed = result.children[1]!;
      expect("failed" in failed && failed.failed).toContain(FAILED_B);

      const [a, c] = (yield* Effect.forEach(["a", "c"], (name) => childProcess(fixture, name))) as [
        FakeProcess,
        FakeProcess,
      ];
      yield* piTurn(a, "Done A.");
      yield* piTurn(c, "Done C.");
      const inbox = yield* eventually(fixture.regent.inbox(), (list) => list.length === 1);
      expect(inbox[0]!.body).toContain(
        `Batch ${result.batchId} is complete: all 3 of its Requests have ended.`,
      );
      expect(inbox[0]!.body).toContain("Done A.");
      expect(inbox[0]!.body).toContain("Done C.");
      expect(inbox[0]!.body).toContain(FAILED_B);
    }).pipe(Effect.scoped),
  );

  it.effect("under each, the failure raises no item", () =>
    Effect.gen(function* () {
      const fixture = yield* failingB;
      const started = yield* fixture.regent.delegateBatch({ targets: TARGETS, wake: "each" });
      yield* finishDelegate(fixture.subscribe, started);
      const [a] = (yield* Effect.forEach(["a", "c"], (name) => childProcess(fixture, name))) as [
        FakeProcess,
        FakeProcess,
      ];
      yield* piTurn(a, "Done A.");
      const inbox = yield* eventually(fixture.regent.inbox(), (list) => list.length === 1);
      expect(inbox[0]!.body).toContain("Done A.");
      yield* settle;
      expect(yield* fixture.regent.inbox()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
