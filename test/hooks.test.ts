/**
 * Lifecycle Hooks (#173, ADR-0015), driven over the Daemon socket. The fake Hook runner records
 * each run's payload and plays a Hook's `regent` calls by connecting with the run's credential,
 * as a real Hook's CLI does.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Compares a Hook's cwd with the Project's real path.
import * as NodeFS from "node:fs";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import { HOOK_CREDENTIAL_VARIABLE } from "../src/hooks/HookRuns.ts";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { ApprovalAnswer } from "../src/approvals/operations.ts";
import { BenInboxRead } from "../src/attention/operations.ts";
import { MessageSend, WakeBudgetReset } from "../src/headless/operations.ts";
import { QuestionAnswer } from "../src/requests/operations.ts";
import { ThreadArchive, ThreadCreate } from "../src/threads/operations.ts";
import { type DelegateFixture, piTurn, setupDelegate, single } from "./delegateFixture.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { connect, isRejection, tempStateDir } from "./harness.ts";

const OK: HookOutcome = { ok: true };

/** A client speaking as the Hook of `run`, as its `regent` would. */
const asHook = (fixture: DelegateFixture, run: FakeHookRun) =>
  connect(fixture.socketPath, { hook: { credential: run.credential } });

/** A pi Parent with a live process and Adapter. */
const piParent = (fixture: DelegateFixture, name = "lead") =>
  Effect.gen(function* () {
    const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: name }))
      .thread;
    const process = yield* fixture.wake(fixture.pi, thread.id);
    const link = yield* fixture.linkOf(process);
    return { thread, process, link };
  });

const runsOf = (fixture: DelegateFixture, event: string) =>
  fixture.hooks.runs.filter((run) => run.payload.event === event);

const reasonOf = (reply: unknown) => (isRejection(reply) ? reply.error.message : undefined);

describe("lifecycle Hooks", () => {
  it.effect(
    "each event runs its Hooks with the documented payload, in the Thread's Workspace",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          config: [
            "[hooks]",
            'post-create = ["created"]',
            'post-archive = ["archived"]',
            '[hooks.post-request-end]\nended = ["ended"]',
            '[hooks.post-attention]\nfirst = ["one"]\nsecond = ["two"]',
          ].join("\n"),
        });
        const { regent, hooks } = fixture;
        const parent = yield* piParent(fixture);
        const created = yield* hooks.next;
        expect(created.argv).toEqual(["created"]);
        expect(created.cwd).toBe(NodeFS.realpathSync(fixture.alpha));
        expect(created.payload).toMatchObject({
          version: 1,
          event: "post-create",
          hook: "post-create",
          thread: { id: parent.thread.id, name: "lead", project: "alpha" },
          parent: null,
          depth: 0,
        });
        // The Thread as `regent show --json` gives it.
        expect(created.payload.thread).toEqual(
          expect.objectContaining({ recentMessages: expect.any(Array) }),
        );

        const sent = yield* parent.link.delegate({ task: "Say done." });
        expect(sent.isError).toBe(false);
        yield* piTurn(parent.process, "Waiting.");
        const child = yield* regent.show("general-1");
        const childCreated = yield* hooks.next;
        expect(childCreated.payload).toMatchObject({
          event: "post-create",
          thread: { id: child.id },
          parent: { id: parent.thread.id, name: "lead" },
        });

        const childProcess = yield* fixture.processOf(fixture.pi, child.id);
        expect(childProcess.prompts).toHaveLength(1);
        yield* piTurn(childProcess, "done");
        const ended = yield* hooks.next;
        expect(ended.argv).toEqual(["ended"]);
        expect(ended.payload).toMatchObject({
          event: "post-request-end",
          hook: "ended",
          thread: { id: child.id },
          parent: { id: parent.thread.id },
          request: { responderId: child.id, state: "replied", outcome: "done" },
        });

        // Each Hook in a named table runs, in order, with the same item notify_command got.
        yield* parent.link.send({ to: "human", body: "Look at this." });
        const item = yield* fixture.notifier.next;
        const [first, second] = [yield* hooks.next, yield* hooks.next];
        expect([first.payload.hook, second.payload.hook]).toEqual(["first", "second"]);
        expect(first.payload).toMatchObject({ event: "post-attention", attention: item });
        expect(first.payload.thread?.id).toBe(parent.thread.id);

        yield* regent.archive(child.id);
        const archived = yield* hooks.next;
        expect(archived.payload).toMatchObject({
          event: "post-archive",
          thread: { id: child.id },
        });
      }).pipe(Effect.scoped),
  );

  it.effect("a Hook that archives its own Thread finishes, and post-archive still runs", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks]\npost-request-end = ["close"]\npost-archive = ["archived"]',
      });
      const finished: Array<unknown> = [];
      fixture.hooks.play((run) =>
        run.payload.event !== "post-request-end"
          ? Effect.succeed(OK)
          : Effect.scoped(
              Effect.gen(function* () {
                const client = yield* asHook(fixture, run);
                finished.push(
                  yield* client.tryDispatch(
                    ThreadArchive,
                    {},
                    { threadId: run.payload.thread!.id },
                  ),
                );
                return OK;
              }),
            ).pipe(Effect.orDie),
      );
      const parent = yield* piParent(fixture);
      yield* parent.link.delegate({ task: "Say done." });
      yield* piTurn(parent.process, "Waiting.");
      const child = yield* fixture.regent.show("general-1");
      const childProcess = yield* fixture.processOf(fixture.pi, child.id);
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "done");
      yield* fixture.drain();
      const archived = runsOf(fixture, "post-archive");
      expect(archived).toHaveLength(1);
      expect(archived[0]!.payload.thread?.id).toBe(child.id);
      expect(finished.map(reasonOf)).toEqual([undefined]);
      expect(
        (yield* fixture.regent.attention()).filter((item) => item.kind.startsWith("hook-")),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("runs no Hook for an event the config leaves out", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: '[hooks]\npost-archive = ["archived"]' });
      const thread = (yield* fixture.verbs.ben.create({
        where: { project: "alpha" },
        name: "quiet",
      })).thread;
      yield* fixture.drain();
      expect(fixture.hooks.runs).toEqual([]);
      yield* fixture.regent.archive(thread.id);
      expect((yield* fixture.hooks.next).payload.event).toBe("post-archive");
    }).pipe(Effect.scoped),
  );

  it.effect("a Hook's Message is from hook:<name>, unsolicited, and spends a Wake", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: '[hooks.post-create]\nnudge = ["nudge"]' });
      const { regent, verbs, hooks } = fixture;
      const target = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "target" }))
        .thread;
      yield* hooks.next;
      hooks.play((run) =>
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* asHook(fixture, run);
            yield* client.dispatch(
              MessageSend,
              { body: "Check the build.", deliveryMode: "queue" },
              { threadId: target.id },
            );
            return OK;
          }),
        ).pipe(Effect.orDie),
      );
      yield* verbs.ben.create({ where: { project: "alpha" }, name: "trigger" });
      const process = yield* fixture.processOf(fixture.pi, target.id);
      expect(process.prompts).toHaveLength(1);
      expect(process.prompts[0]).toContain(`the human's Hook "nudge"`);
      expect(process.prompts[0]).toContain("Check the build.");
      const shown = yield* regent.show(target.id);
      expect(shown.recentMessages[0]).toMatchObject({ sender: "hook:nudge" });
      expect(shown.wakeBudgetLeft).toBe(shown.wakeBudget - 1);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a Hook's Approval, Question answer, Wake budget reset, and Inbox read", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ config: '[hooks.post-create]\nmeddle = ["meddle"]' });
      const replies: Array<unknown> = [];
      fixture.hooks.play((run) =>
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* asHook(fixture, run);
            const threadId = run.payload.thread!.id;
            replies.push(
              yield* client.tryDispatch(ApprovalAnswer, { approvalId: "a", decision: "allow" }),
              yield* client.tryDispatch(QuestionAnswer, { questionId: "q", answer: "yes" }),
              yield* client.tryDispatch(WakeBudgetReset, {}, { threadId }),
              yield* client.tryDispatch(BenInboxRead, { messageIds: [] }),
            );
            return OK;
          }),
        ).pipe(Effect.orDie),
      );
      yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "target" });
      yield* fixture.drain();
      expect(replies.map(reasonOf)).toEqual(
        ["approval.answer", "question.answer", "wake.budget.reset", "ben.inbox.read"].map(
          (type) => `Hook "meddle" cannot send ${type}: only the human can.`,
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a Hook's credential works only while it runs, under a variable agents never hold",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ config: '[hooks.post-create]\nlook = ["look"]' });
        const thread = (yield* fixture.verbs.ben.create({
          where: { project: "alpha" },
          name: "watched",
        })).thread;
        const run = yield* fixture.hooks.next;
        expect(HOOK_CREDENTIAL_VARIABLE).not.toMatch(/^REGENT_(THREAD|TOKEN)$/);
        expect(run.env[HOOK_CREDENTIAL_VARIABLE]).toBe(run.credential);
        expect(run.env["REGENT_THREAD"]).toBeUndefined();
        expect(run.env["REGENT_TOKEN"]).toBeUndefined();
        expect(run.env["REGENT_STATE_DIR"]).toBe(fixture.stateDir);
        // Once the run has ended, its credential opens no connection.
        yield* fixture.drain();
        const attempt = yield* Effect.result(Effect.scoped(asHook(fixture, run)));
        expect(attempt._tag === "Failure" && attempt.failure.message).toContain(
          "Hook credential is unknown or its run has ended",
        );
        // A Hook connection's commands are refused at once once the run has ended.
        const gate = yield* Deferred.make<void>();
        const replied = yield* Deferred.make<unknown>();
        fixture.hooks.play((next) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const client = yield* asHook(fixture, next).pipe(Scope.provide(scope), Effect.orDie);
            // The run ends while its connection stays open.
            yield* Effect.forkDetach(
              Deferred.await(gate).pipe(
                Effect.andThen(
                  client.tryDispatch(ThreadArchive, {}, { threadId: thread.id }).pipe(Effect.orDie),
                ),
                Effect.tap((reply) => Deferred.succeed(replied, reply)),
                Effect.ensuring(Scope.close(scope, Exit.void)),
              ),
            );
            return OK;
          }),
        );
        yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "second" });
        yield* fixture.hooks.next;
        yield* fixture.drain();
        yield* Deferred.succeed(gate, undefined);
        expect(reasonOf(yield* Deferred.await(replied))).toContain(
          "Hook credential is unknown or its run has ended",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("a chain of Hooks past depth 8 stops, with an Attention item naming it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks.post-create]\nspawn = ["spawn"]\n[hooks.post-attention]\ntell = ["tell"]',
      });
      // Each new Thread's Hook creates the next one, and so does the post-attention Hook.
      fixture.hooks.play((run) =>
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* asHook(fixture, run);
            yield* client.dispatch(ThreadCreate, {
              project: "alpha",
              name: run.payload.event === "post-attention" ? "told" : `t${run.payload.depth + 1}`,
            });
            return OK;
          }),
        ).pipe(Effect.orDie),
      );
      yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "t0" });
      yield* fixture.drain();
      const items = yield* fixture.regent.attention();
      expect(runsOf(fixture, "post-create").map((run) => run.payload.depth)).toEqual([
        0, 1, 2, 3, 4, 5, 6, 7, 8,
      ]);
      expect(items.map((item) => item.kind)).toContain("hook-chain");
      const chain = items.find((item) => item.kind === "hook-chain")!;
      expect(chain.thread).toBe("alpha/t9");
      expect(chain.summary).toContain("past the limit of 8");
      expect(chain.summary).toContain(
        "post-create alpha/t0 → hook:spawn; post-create alpha/t1 → hook:spawn;",
      );
      // Ben hears of the stopped chain, at the cap, so what that Hook does runs no more Hooks.
      const told = runsOf(fixture, "post-attention");
      expect(told).toHaveLength(1);
      expect(told[0]!.payload).toMatchObject({ depth: 8, attention: { id: chain.id } });
      expect((yield* fixture.regent.list()).map((thread) => thread.name)).toContain("told");
      expect(runsOf(fixture, "post-create")).toHaveLength(9);
      expect(
        (yield* fixture.regent.attention()).filter((item) => item.kind === "hook-chain"),
      ).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a Thread's Hooks in event order, and other Threads' alongside them", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks]\npost-create = ["created"]\npost-archive = ["archived"]',
      });
      const gate = yield* Deferred.make<void>();
      fixture.hooks.play((run) =>
        run.payload.thread?.name === "slow" && run.payload.event === "post-create"
          ? Deferred.await(gate).pipe(Effect.as(OK))
          : Effect.succeed(OK),
      );
      const slow = (yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "slow" }))
        .thread;
      yield* fixture.hooks.next;
      yield* fixture.regent.archive(slow.id);
      yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "quick" });
      const quick = yield* fixture.hooks.next;
      expect(quick.payload).toMatchObject({ event: "post-create", thread: { name: "quick" } });
      // The slow Thread's post-create runs, held on the gate, so its post-archive waits behind it.
      yield* fixture.drain({ held: 1 });
      expect(runsOf(fixture, "post-archive")).toEqual([]);
      yield* Deferred.succeed(gate, undefined);
      expect((yield* fixture.hooks.next).payload).toMatchObject({
        event: "post-archive",
        thread: { name: "slow" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a failing Hook raises one Attention item per Hook and Thread until it succeeds", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config:
          '[hooks]\npost-create = ["created"]\npost-archive = ["archived"]\npost-attention = ["told"]',
      });
      const failing = new Set(["post-create", "post-archive", "post-attention"]);
      fixture.hooks.play((run) =>
        Effect.sync((): HookOutcome =>
          failing.has(run.payload.hook)
            ? { ok: false, detail: `${run.argv[0]} exited with code 3: no disk` }
            : OK,
        ),
      );
      const a = (yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      const created = yield* fixture.notifier.next;
      expect(created).toMatchObject({
        kind: "hook-failed",
        thread: "alpha/a",
        summary:
          'Hook "post-create" (post-create) failed for alpha/a: created exited with code 3: no disk',
      });
      expect(created.hint).toContain(`${fixture.configDir}/config.toml`);
      // post-attention fails on that item, and again on its own item, which raises no second one.
      const told = yield* fixture.notifier.next;
      expect(told.summary).toContain('Hook "post-attention" (post-attention) failed for alpha/a');
      yield* fixture.drain();
      expect(runsOf(fixture, "post-attention")).toHaveLength(2);
      expect(fixture.notifier.items).toHaveLength(2);

      failing.delete("post-attention");
      yield* fixture.regent.archive(a.id);
      expect((yield* fixture.notifier.next).summary).toContain('Hook "post-archive"');
      yield* fixture.drain();
      const items = yield* fixture.regent.attention();
      expect(items.find((item) => item.id === told.id)?.resolvedAt).not.toBeNull();
      expect(items.find((item) => item.id === told.id)?.resolution).toBe(
        'Hook "post-attention" succeeded.',
      );
      expect(
        items
          .filter((item) => item.resolvedAt === null)
          .map((item) => item.summary.split(" failed")[0]),
      ).toEqual(['Hook "post-create" (post-create)', 'Hook "post-archive" (post-archive)']);
    }).pipe(Effect.scoped),
  );

  it.effect("a Hook cut off by a Daemon restart runs again", () =>
    Effect.gen(function* () {
      const root = yield* tempStateDir;
      const stateDir = yield* tempStateDir;
      const config = '[hooks.post-create]\nslow = ["slow"]';
      const first = yield* Scope.make();
      const before = yield* setupDelegate({ config, dirs: { root, stateDir } }).pipe(
        Scope.provide(first),
      );
      before.hooks.play(() => Effect.never);
      const thread = (yield* before.verbs.ben.create({ where: { project: "alpha" }, name: "a" }))
        .thread;
      expect((yield* before.hooks.next).payload.thread?.id).toBe(thread.id);
      yield* Scope.close(first, Exit.void);

      const after = yield* setupDelegate({ config, dirs: { root, stateDir } });
      const replayed = yield* after.hooks.next;
      expect(replayed.payload).toMatchObject({ event: "post-create", thread: { id: thread.id } });
    }).pipe(Effect.scoped),
  );
});

/** Field `key` of a tool reply's `key: value` lines. */
const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

/** Each post-attention run's payload, with the kind of item it ran for. */
const toldOf = (fixture: DelegateFixture) =>
  runsOf(fixture, "post-attention").map((run) => ({
    kind: (run.payload["attention"] as { readonly kind: string }).kind,
    payload: run.payload,
  }));

describe("post-attention and the Request an item is about", () => {
  it.effect("a request-stalled item's payload carries the stalled Request", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: 'request_attention_after_seconds = 600\n[hooks]\npost-attention = ["told"]',
      });
      const stalled = single(
        (yield* fixture.verbs.ben.delegate({
          where: { project: "alpha" },
          task: "Stall here.",
          name: "kid",
        })).delegated,
      );
      const process = yield* fixture.processOf(fixture.pi, stalled.thread.id);
      expect(process.prompts).toHaveLength(1);
      // Cut off: no Reply, and the responder is idle with nothing holding it.
      yield* piTurn(process, "Half.", "interrupted");
      yield* fixture.drain({ advance: true });

      const told = toldOf(fixture);
      expect(told.map((each) => each.kind)).toEqual(["request-stalled"]);
      const payload = told[0]!.payload;
      // The same shape post-request-end gives, and the payload is still version 1.
      expect(payload).toMatchObject({
        version: 1,
        thread: { id: stalled.thread.id },
        request: { id: stalled.requestId, state: "open" },
      });
      // Its age is as of the run.
      expect(payload["request"]).toEqual({
        ...(yield* fixture.query("request.get", { requestId: stalled.requestId })),
        ageSeconds: expect.any(Number),
      });

      // `regent hooks test` shows the same Request.
      const preview = yield* fixture.query("hook.test", {
        project: "alpha",
        event: "post-attention",
        ref: "kid",
      });
      expect(preview.hooks[0]!.input).toMatchObject({
        request: { ...(payload["request"] as object), ageSeconds: expect.any(Number) },
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a question-unanswered item's payload carries the Question, and an item about no Request has none",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          config: 'wake_budget = 1\n[hooks]\npost-attention = ["told"]',
        });
        const lead = (yield* fixture.verbs.ben.create({
          where: { project: "alpha" },
          name: "lead",
        })).thread;
        const leadProcess = yield* fixture.wake(fixture.pi, lead.id);
        const leadLink = yield* fixture.linkOf(leadProcess);
        yield* leadLink.delegate({ task: "Fix the login bug.", name: "worker" });
        yield* piTurn(leadProcess, "Delegated.");
        const worker = yield* fixture.regent.show("worker");
        const workerProcess = yield* fixture.processOf(fixture.pi, worker.id);
        expect(workerProcess.prompts).toHaveLength(1);
        const workerLink = yield* fixture.linkOf(workerProcess);
        const ask = (question: string) =>
          Effect.gen(function* () {
            yield* workerProcess.startTurn;
            const asked = yield* workerLink.ask({ question });
            yield* workerProcess.endTurn("completed", "I asked.");
            yield* workerProcess.handled;
            yield* fixture.drain();
            return field(asked.text, "question_id")!;
          });

        // The first Question spends the Parent's only Wake, so the second opens its item at once.
        yield* ask("First?");
        expect(leadProcess.prompts).toHaveLength(2);
        yield* piTurn(leadProcess, "Not now.");
        yield* fixture.verbs.ben.send({ to: { ref: worker.id }, body: "Ask again." });
        yield* fixture.drain();
        expect(workerProcess.prompts).toHaveLength(2);
        const second = yield* ask("Second?");

        const told = toldOf(fixture);
        const question = told.find((each) => each.kind === "question-unanswered");
        expect(question?.payload).toMatchObject({
          thread: { id: worker.id },
          request: { id: second, state: "open" },
        });
        const spent = told.find((each) => each.kind === "wake-budget-spent");
        expect(spent).toBeDefined();
        expect(spent!.payload).not.toHaveProperty("request");
      }).pipe(Effect.scoped),
  );
});
