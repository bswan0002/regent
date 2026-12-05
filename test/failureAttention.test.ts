/**
 * Attention for failures that waiting won't fix (#427): a `credentials` or `billing` failure
 * raises one `account-blocked` item per account and class, and a `thread` failure one
 * `turn-failed` item on its Thread. Neither pauses nor retries. pi Threads on the fake driver play
 * the harness; their account is pi's agent directory and the provider of their model.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type AttachSetupOptions, setupAttach } from "./attachFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";

type Running = Effect.Success<ReturnType<typeof setupAttach>>;
type Failure = Parameters<FakeProcess["endTurn"]>[2];

/** A role that puts its Threads on another account: another model provider. */
const ROLES = [`[roles.anthropic]`, `model = "anthropic/claude-opus-5-5"`, ``].join("\n");

const setup = (options: AttachSetupOptions = {}) => setupAttach({ projectToml: ROLES, ...options });

/** The user gives the idle Thread a job, and its turn ends as given. */
const turn = (
  daemon: Running,
  threadId: string,
  process: FakeProcess,
  outcome: "completed" | "failed",
  failure?: Failure,
) =>
  Effect.gen(function* () {
    yield* daemon.world.verbs.human.send({ to: { ref: threadId }, body: "A job." });
    yield* daemon.world.drain();
    yield* process.startTurn;
    yield* process.endTurn(outcome, outcome === "failed" ? "It failed." : "Done.", failure);
    yield* process.handled;
    yield* daemon.world.drain();
  });

const open = (daemon: Running) =>
  daemon.world.regent
    .attention()
    .pipe(Effect.map((items) => items.filter((item) => item.kind !== "message-to-human")));

describe("Attention for a failure waiting won't fix", () => {
  it.effect(
    "raises one account-blocked item for an account's credentials, resolved by a completed turn",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setup();
        const a = yield* daemon.idleThread;
        const b = yield* daemon.idleThread;
        const credentials = { class: "credentials", label: "authentication_failed" } as const;
        yield* turn(daemon, a.thread.id, a.process, "failed", credentials);
        yield* turn(daemon, b.thread.id, b.process, "failed", credentials);

        const items = yield* open(daemon);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          kind: "account-blocked",
          threadId: a.thread.id,
          summary: expect.stringMatching(/^Account pi:.+:openai-codex .*credentials/),
        });
        expect(items[0]!.summary).toContain("authentication_failed");
        expect(
          daemon.world.notifier.items.filter((item) => item.kind === "account-blocked"),
        ).toHaveLength(1);
        // No pause: the account's Threads still take deliveries.
        expect((yield* daemon.world.regent.show(b.thread.id)).paused).toBeUndefined();

        yield* turn(daemon, b.thread.id, b.process, "completed");

        expect(yield* open(daemon)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("raises a billing failure's item apart from the credentials one", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      const b = yield* daemon.idleThread;
      yield* turn(daemon, a.thread.id, a.process, "failed", { class: "credentials" });
      yield* turn(daemon, b.thread.id, b.process, "failed", {
        class: "billing",
        label: "billing_error",
      });

      const items = yield* open(daemon);
      expect(items.map((item) => [item.kind, item.threadId])).toEqual([
        ["account-blocked", a.thread.id],
        ["account-blocked", b.thread.id],
      ]);
      expect(items[1]!.summary).toContain("billing");
      expect(
        daemon.world.notifier.items.filter((item) => item.kind === "account-blocked"),
      ).toHaveLength(2);

      yield* turn(daemon, a.thread.id, a.process, "completed");

      expect(yield* open(daemon)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves an account's item open when a turn on another account completes", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      yield* turn(daemon, a.thread.id, a.process, "failed", { class: "billing" });
      const { thread } = yield* daemon.world.verbs.human.create({
        where: { project: "alpha" },
        role: "anthropic",
      });
      yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "A job." });
      const other = yield* daemon.fake.started(thread.id);
      yield* other.startTurn;
      yield* other.endTurn("completed", "Done.");
      yield* other.handled;
      yield* daemon.world.drain();

      expect((yield* open(daemon)).map((item) => item.kind)).toEqual(["account-blocked"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "raises a turn-failed item on the Thread alone, resolved by its next completed turn",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setup();
        const a = yield* daemon.idleThread;
        const b = yield* daemon.idleThread;
        yield* turn(daemon, a.thread.id, a.process, "failed", {
          class: "thread",
          label: "model_not_found",
        });

        const items = yield* open(daemon);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ kind: "turn-failed", threadId: a.thread.id });
        expect(items[0]!.summary).toContain("model_not_found");
        expect(daemon.world.notifier.items.map((item) => item.kind)).toContain("turn-failed");

        // Another Thread on the same account completing a turn fixes nothing of a's.
        yield* turn(daemon, b.thread.id, b.process, "completed");
        expect((yield* open(daemon)).map((item) => item.kind)).toEqual(["turn-failed"]);

        yield* turn(daemon, a.thread.id, a.process, "completed");
        expect(yield* open(daemon)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("resolves a Thread's turn-failed item when it is archived", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      yield* turn(daemon, a.thread.id, a.process, "failed", { class: "thread" });
      expect((yield* open(daemon)).map((item) => item.kind)).toEqual(["turn-failed"]);

      yield* daemon.world.verbs.human.archive({ thread: { ref: a.thread.id } });
      yield* daemon.world.drain();

      expect(yield* open(daemon)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("raises nothing for a transient or unclassed failure", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      yield* turn(daemon, a.thread.id, a.process, "failed", {
        class: "transient",
        label: "overloaded",
      });
      yield* turn(daemon, a.thread.id, a.process, "failed");

      expect(yield* open(daemon)).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
