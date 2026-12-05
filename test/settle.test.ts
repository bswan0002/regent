/**
 * Settling what a gone process was sent (#413, ADR-0017), over the socket with the fake driver.
 * The test plays the harness's record: the world's settle script gives the verdict the registry
 * entry's evidence reader would. A crash is a database image (`crashImage`), as in
 * `recovery.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A crash test edits the database the crash left, as an older build left it, and writes the transcript Claude left.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as CodexError from "../src/codex/appServer/errors.ts";
import { makeCodexHarness } from "../src/codex/harness.ts";
import { claudePromptUuid } from "../src/claude/promptUuid.ts";
import { DriverError } from "../src/headless/Driver.ts";
import type { PeekEvent } from "../src/headless/operations.ts";
import { statePaths } from "../src/paths.ts";
import { type AttachSetupOptions, setupAttach } from "./attachFixture.ts";
import { crashImage, tempStateDir } from "./harness.ts";
import { readOutsideDaemon } from "./realWait.ts";
import { makeCodexHome } from "./scriptedCodex.ts";
import type { SettleScript } from "./world.ts";

type Running = Effect.Success<ReturnType<typeof setupAttach>>;

const REPEAT = "This Message may be a repeat.";

/** A first daemon that can crash or stop, then hand over to the next on the same directories. */
const restartable = (options: Omit<AttachSetupOptions, "root" | "stateDir"> = {}) =>
  Effect.gen(function* () {
    const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
    const first = yield* setupAttach({
      ...options,
      ...dirs,
    }).pipe(Scope.provide(scope));
    const boot = (next: Omit<AttachSetupOptions, "root" | "stateDir">) =>
      setupAttach({
        ...options,
        ...next,
        ...dirs,
      });
    return {
      first,
      /** The first daemon crashes here. `edit` changes the database the crash left. */
      crash: (
        next: Omit<AttachSetupOptions, "root" | "stateDir"> = {},
        edit: (database: NodeSqlite.DatabaseSync) => void = () => {},
      ) =>
        Effect.gen(function* () {
          const image = yield* crashImage(dirs.stateDir);
          yield* Scope.close(scope, Exit.void);
          yield* image.restore;
          const database = new NodeSqlite.DatabaseSync(statePaths(dirs.stateDir).database);
          try {
            edit(database);
          } finally {
            database.close();
          }
          return yield* boot(next);
        }),
      /** `regent daemon stop`, then a start. */
      stop: (next: Omit<AttachSetupOptions, "root" | "stateDir"> = {}) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          return yield* boot(next);
        }),
    };
  });

/** A Thread that ran a turn, then was sent `body`, which its process holds unread. */
const sentTo = (daemon: Running, body = "Open a PR.") =>
  Effect.gen(function* () {
    const { thread, process } = yield* daemon.idleThread;
    yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body });
    yield* daemon.world.drain();
    expect(process.prompts).toEqual(["First task.", body]);
    return { thread, process };
  });

/** The process dies by itself, and the daemon settles what it was sent. */
const dies = (daemon: Running) =>
  Effect.gen(function* () {
    const dying = daemon.fake.latest;
    yield* dying.exit(1);
    yield* dying.released;
    yield* daemon.world.drain();
  });

/** A script whose reader waits for `release` once it is asked. */
const heldScript = (verdict: "read" | "unread") =>
  Effect.gen(function* () {
    const asked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const script: SettleScript = () =>
      Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(verdict),
      );
    return {
      script,
      asked: Deferred.await(asked),
      release: Deferred.succeed(release, undefined),
    };
  });

/** Records the Thread's peek events from now on, once the subscription is live. */
const peekQueue = (daemon: Running, threadId: string) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<PeekEvent>();
    yield* daemon.world.regent.peek(threadId).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    yield* Queue.take(events);
    return events;
  });

/** Takes peek events until one `matches`, and returns it. */
const peekUntil = (events: Queue.Queue<PeekEvent>, matches: (event: PeekEvent) => boolean) =>
  Effect.gen(function* () {
    while (true) {
      const event = yield* Queue.take(events);
      if (matches(event)) return event;
    }
  });

describe("settling after a process exit", () => {
  it.effect("marks a read delivery done, and continues the turn it started, which was cut", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach({ settle: () => "read" });
      const { thread } = yield* sentTo(daemon);

      yield* dies(daemon);

      expect(daemon.fake.processes).toHaveLength(2);
      expect(daemon.fake.latest.prompts).toHaveLength(1);
      expect(daemon.fake.latest.prompts[0]).toContain("Continue where you left off.");
      expect(daemon.fake.latest.prompts[0]).not.toContain("Open a PR.");
      const detail = yield* daemon.world.regent.show(thread.id);
      expect(detail.recentMessages.find((m) => m.body === "Open a PR.")).toMatchObject({
        status: "delivered",
      });
      // The turn the read prompt started, which the ledger never saw, is recorded cut.
      expect(detail.recentTurns[0]).toMatchObject({ origin: "regent", status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("counts each read-and-cut turn's continuation against the crash-loop cap", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach({ settle: () => "read" });
      const { thread } = yield* sentTo(daemon);

      // Each process dies holding the continuation it was sent, which it read.
      for (let i = 0; i < 3; i++) yield* dies(daemon);
      expect(daemon.fake.processes).toHaveLength(4);
      expect(yield* daemon.world.regent.attention()).toEqual([]);

      yield* dies(daemon);

      expect(daemon.fake.processes).toHaveLength(4);
      expect((yield* daemon.world.regent.attention()).map((item) => item.kind)).toEqual([
        "crash-loop",
      ]);
      expect((yield* daemon.world.regent.show(thread.id)).turnState).toBe("cut-off");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "holds a Message sent while the verdict is pending, and sends it after the unread one",
    () =>
      Effect.gen(function* () {
        const held = yield* heldScript("unread");
        const daemon = yield* setupAttach({ settle: held.script });
        const { thread } = yield* sentTo(daemon, "First.");
        yield* daemon.fake.latest.exit(1);
        yield* daemon.fake.latest.released;
        yield* held.asked;
        yield* daemon.world.drain({ held: 1 });

        const sent = yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "Second.",
        });
        yield* daemon.world.drain({ held: 1 });
        expect(sent.sent).toMatchObject({ outcome: "queued" });
        expect(daemon.fake.processes).toHaveLength(1);

        yield* held.release;
        yield* daemon.world.drain();

        expect(daemon.fake.processes).toHaveLength(2);
        expect(daemon.fake.latest.prompts).toHaveLength(1);
        expect(daemon.fake.latest.prompts[0]).toMatch(
          /\[1\][^\n]*\nFirst\.[\s\S]*\[2\][^\n]*\nSecond\./,
        );
        expect(daemon.fake.latest.prompts[0]).not.toContain(REPEAT);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "holds a delivery scheduled behind the sent one until the verdict, then keeps order",
    () =>
      Effect.gen(function* () {
        const held = yield* heldScript("unread");
        const daemon = yield* setupAttach({ settle: held.script });
        const { thread, process } = yield* daemon.idleThread;
        yield* process.startTurn;
        yield* process.handled;
        // The first steer is sent and its write held; the second waits behind it, scheduled.
        daemon.fake.holdNextWrites(1, "after-send");
        yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "S1.",
          mode: "steer",
        });
        yield* daemon.fake.writeHeld;
        yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "S2.",
          mode: "steer",
        });

        yield* process.exit(1);
        yield* process.released;
        yield* daemon.fake.releaseWrites;
        yield* held.asked;
        yield* daemon.world.drain({ held: 1 });
        expect(process.steers.map((steer) => steer.text)).toEqual(["S1."]);
        expect(daemon.fake.processes).toHaveLength(1);

        yield* held.release;
        yield* daemon.world.drain();
        // The cut turn is continued first; both steers follow it, in order.
        const next = daemon.fake.latest;
        expect(next.prompts).toHaveLength(1);
        expect(next.prompts[0]).toContain("Continue where you left off.");
        yield* next.startTurn;
        yield* next.endTurn("completed", "Done.");
        yield* next.handled;
        yield* daemon.world.drain();
        expect(next.prompts[1]).toMatch(/S1\.[\s\S]*S2\./);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a verdict after a new process opened a turn delivers nothing until that turn ends (#635)",
    () =>
      Effect.gen(function* () {
        // The harness's record answers once the new process has opened its turn.
        let beforeVerdict: Effect.Effect<void> = Effect.void;
        const daemon = yield* setupAttach({
          settle: () => Effect.suspend(() => beforeVerdict).pipe(Effect.as("unread" as const)),
        });
        const { thread, process } = yield* daemon.idleThread;
        yield* process.startTurn;
        yield* process.handled;
        yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "S1.",
          mode: "steer",
        });
        yield* daemon.world.drain();
        // The exit expires this approval, so the turn it cuts waits for the user, not a continuation.
        yield* process.requestApproval({
          requestId: "toolu_1",
          tool: "Write",
          input: { file_path: "/tmp/out.txt", content: "hi" },
          title: "pi wants to write out.txt",
        });
        yield* process.handled;
        yield* daemon.world.drain();
        // S2's effect is claimed, and its write waits before its send.
        daemon.fake.holdNextWrites(1, "before-send");
        yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "S2.",
          mode: "steer",
        });
        yield* daemon.fake.writeHeld;
        yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Then this." });

        // S2 is claimed, so it outlives the exit: its write finds the lease gone, and its retry
        // starts a new process, which opens a turn before the verdict on S1.
        yield* process.exit(1);
        yield* process.released;
        beforeVerdict = Effect.gen(function* () {
          const next = daemon.fake.latest;
          yield* next.startTurn;
          yield* next.handled;
        });
        yield* daemon.fake.releaseWrites;
        yield* daemon.world.drain({ advance: true });
        expect(daemon.fake.processes).toHaveLength(2);
        const next = daemon.fake.latest;
        expect(next.prompts).toEqual([expect.stringContaining("S2.")]);

        yield* next.endTurn("completed", "Done.");
        yield* next.handled;
        yield* daemon.world.drain();
        expect(next.prompts).toHaveLength(2);
        expect(next.prompts[1]).toMatch(/S1\.[\s\S]*Then this\./);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a read verdict after a new process opened a turn continues nothing, and that turn stays the latest (#693)",
    () =>
      Effect.gen(function* () {
        // The harness's record answers once the new process has opened its turn.
        let beforeVerdict: Effect.Effect<void> = Effect.void;
        const daemon = yield* setupAttach({
          settle: () => Effect.suspend(() => beforeVerdict).pipe(Effect.as("read" as const)),
        });
        const { thread, process } = yield* daemon.idleThread;
        yield* process.startTurn;
        yield* process.handled;
        yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "S1.",
          mode: "steer",
        });
        yield* daemon.world.drain();
        // S2's effect is claimed, and its write waits before its send.
        daemon.fake.holdNextWrites(1, "before-send");
        yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "S2.",
          mode: "steer",
        });
        yield* daemon.fake.writeHeld;
        yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Then this." });

        // No approval blocks a continuation here, unlike #635's test: the exit leaves the cut
        // turn to the verdict. S2 outlives the exit and starts a new process, which opens a turn before the record
        // says S1 was read.
        yield* process.exit(1);
        yield* process.released;
        beforeVerdict = Effect.gen(function* () {
          const next = daemon.fake.latest;
          yield* next.startTurn;
          yield* next.handled;
        });
        yield* daemon.fake.releaseWrites;
        yield* daemon.world.drain({ advance: true });
        expect(daemon.fake.processes).toHaveLength(2);
        const next = daemon.fake.latest;
        expect(next.prompts).toEqual([expect.stringContaining("S2.")]);
        const during = yield* daemon.world.regent.show(thread.id);
        expect(during.turnState).toBe("working");
        expect(during.recentTurns.slice(0, 2)).toMatchObject([
          { status: "open" },
          { id: expect.stringContaining("turn:settled:"), status: "interrupted" },
        ]);
        // The read steer's Messages are delivered.
        expect(during.recentMessages.find((message) => message.body === "S1.")?.status).toBe(
          "delivered",
        );

        yield* next.endTurn("completed", "Done.");
        yield* next.handled;
        yield* daemon.world.drain();
        expect(next.prompts).toHaveLength(2);
        expect(next.prompts[1]).toContain("Then this.");
        expect(next.prompts[1]).not.toContain("Continue where you left off.");
        const after = yield* daemon.world.regent.show(thread.id);
        expect(after.turnState).not.toBe("cut-off");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a read verdict after a new process opened a turn does not stop the Thread at the crash-loop cap (#693)",
    () =>
      Effect.gen(function* () {
        let beforeVerdict: Effect.Effect<void> = Effect.void;
        const daemon = yield* setupAttach({
          settle: () => Effect.suspend(() => beforeVerdict).pipe(Effect.as("read" as const)),
        });
        const { thread } = yield* sentTo(daemon);
        // Three read-and-cut turns' continuations reach the cap.
        for (let i = 0; i < 3; i++) yield* dies(daemon);
        const process = daemon.fake.latest;
        yield* process.startTurn;
        yield* process.handled;
        yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "S1.",
          mode: "steer",
        });
        yield* daemon.world.drain();
        daemon.fake.holdNextWrites(1, "before-send");
        yield* daemon.world.verbs.human.send({
          to: { ref: thread.id },
          body: "S2.",
          mode: "steer",
        });
        yield* daemon.fake.writeHeld;
        yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Then this." });

        // As above: S2 starts a new process, whose turn opens before the record says S1 was read.
        yield* process.exit(1);
        yield* process.released;
        beforeVerdict = Effect.gen(function* () {
          const next = daemon.fake.latest;
          yield* next.startTurn;
          yield* next.handled;
        });
        yield* daemon.fake.releaseWrites;
        yield* daemon.world.drain({ advance: true });
        expect(daemon.fake.processes).toHaveLength(5);
        // The cut turn is not continued, so it costs no continuation, and the cap stops nothing.
        // The advancing drain passes the open turn's silence timer, which says nothing of a loss.
        expect((yield* daemon.world.regent.attention()).map((item) => item.kind)).not.toContain(
          "crash-loop",
        );
        const next = daemon.fake.latest;
        expect(next.prompts).toEqual([expect.stringContaining("S2.")]);

        yield* next.endTurn("completed", "Done.");
        yield* next.handled;
        yield* daemon.world.drain();
        expect(next.prompts).toHaveLength(2);
        expect(next.prompts[1]).toContain("Then this.");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "resends an unknown delivery marked as a possible repeat, and the timeline says so",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setupAttach({ settle: () => "unknown" });
        const { thread } = yield* sentTo(daemon);
        const events = yield* peekQueue(daemon, thread.id);

        yield* dies(daemon);
        // It waits for the next delivery, as an unread one does.
        expect(daemon.fake.processes).toHaveLength(1);
        expect(yield* peekUntil(events, (event) => event.type === "settled")).toMatchObject({
          verdict: "unknown",
        });

        yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Then rest." });
        yield* daemon.world.drain();

        const prompt = daemon.fake.latest.prompts[0]!;
        expect(prompt).toContain("[1] From the human (it may be a repeat:");
        expect(prompt).toContain("Open a PR.");
        expect(prompt).toContain("[2] From the human:\nThen rest.");
        expect(yield* peekUntil(events, (event) => event.type === "sent")).toMatchObject({
          possibleRepeat: true,
        });
      }).pipe(Effect.scoped),
  );

  it.effect("puts a lost session's delivery back, for the lost-session path to replace it", () =>
    Effect.gen(function* () {
      // pi's own reader: the fake writes no session file, so it is gone.
      const daemon = yield* setupAttach({ settle: () => undefined });
      const { thread, process } = yield* daemon.idleThread;
      yield* process.startTurn;
      yield* process.handled;
      yield* daemon.world.verbs.human.send({
        to: { ref: thread.id },
        body: "Also this.",
        mode: "steer",
      });
      yield* daemon.world.drain();
      expect(process.steers.map((steer) => steer.text)).toEqual(["Also this."]);
      daemon.fake.loseSession(process.sessionRef);

      yield* dies(daemon);

      const prompt = daemon.fake.latest.prompts[0]!;
      expect(prompt).toContain("could not be resumed");
      expect(prompt).toContain("Also this.");
      expect(prompt).not.toContain(REPEAT);
      expect((yield* daemon.world.regent.attention()).map((item) => item.kind)).toEqual([
        "lost-session",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("settling after a daemon restart", () => {
  it.effect("continues a read delivery's cut turn for free after a planned stop", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread } = yield* sentTo(daemons.first);
      const before = yield* daemons.first.world.regent.show(thread.id);

      const next = yield* daemons.stop({ settle: () => "read" });

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain("Regent was restarted");
      expect(next.fake.prompts[0]).not.toContain("Open a PR.");
      yield* next.fake.latest.startTurn;
      yield* next.fake.latest.handled;
      const after = yield* next.world.regent.show(thread.id);
      expect(after.recentTurns.slice(0, 2)).toMatchObject([
        { origin: "continuation", status: "open" },
        { origin: "regent", status: "interrupted" },
      ]);
      expect(after.wakeBudgetLeft).toBe(before.wakeBudgetLeft);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a settle the crash cut again after the restart", () =>
    Effect.gen(function* () {
      const held = yield* heldScript("read");
      const daemons = yield* restartable({ settle: held.script });
      const { thread } = yield* sentTo(daemons.first);
      yield* daemons.first.fake.latest.exit(1);
      yield* daemons.first.fake.latest.released;
      yield* held.asked;

      const next = yield* daemons.crash({ settle: () => "unread" });

      yield* next.world.drain();
      // Unread after an exit, so it waits for the next delivery.
      expect(next.fake.prompts).toHaveLength(0);
      expect((yield* next.world.regent.show(thread.id)).inboxCount).toBe(1);
      yield* next.world.verbs.human.send({ to: { ref: thread.id }, body: "Again." });
      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toMatch(/Open a PR\.[\s\S]*Again\./);
    }).pipe(Effect.scoped),
  );

  it.effect("ends in the unknown verdict when the record can't be read on any attempt", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      yield* sentTo(daemons.first);

      const next = yield* daemons.crash({
        settle: () =>
          Effect.fail(new DriverError({ operation: "read the session", detail: "unreachable" })),
      });

      yield* next.world.drain({ advance: true });
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toMatch(
        /^\[regent: This Message may be a repeat\.[\s\S]*Open a PR\.$/,
      );
      expect(yield* next.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("settles a delivery sent before regent stored its text as unknown", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      yield* sentTo(daemons.first);

      // The record says read, but nothing can be matched without the text.
      const next = yield* daemons.crash({ settle: () => "read" }, (database) => {
        database.exec("UPDATE deliveries SET sent_text = NULL, sent_at = NULL");
      });

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain(REPEAT);
      expect(next.fake.prompts[0]).toContain("Open a PR.");
    }).pipe(Effect.scoped),
  );

  it.effect("settles as unknown for a harness with no evidence reader", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable({
        definitions: (builtIn) =>
          builtIn.map((definition) => ({ ...definition, evidence: undefined })),
      });
      yield* sentTo(daemons.first);

      const next = yield* daemons.crash({ settle: () => undefined });

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain(REPEAT);
      expect(next.fake.prompts[0]).toContain("Open a PR.");
    }).pipe(Effect.scoped),
  );
});

describe("settling a Codex Thread through its app-server (#416)", () => {
  /**
   * A Codex Thread whose process ran its first prompt's turn and was sent "Open a PR.", which
   * Codex keeps as `left` says, as a dead process leaves its thread on disk. The settle asks the
   * real Codex reader, over a scripted app-server.
   */
  const codexSentTo = (left: "queued" | "read") =>
    Effect.gen(function* () {
      const codexHome = makeCodexHome();
      const daemon = yield* setupAttach({ harness: "codex", codexHome, settle: () => undefined });
      const { thread, process } = yield* sentTo(daemon);
      const [first, sent] = process.promptRefs;
      const userMessage = (ref: string | undefined) => ({
        type: "userMessage",
        id: `u-${ref}`,
        clientId: ref,
      });
      codexHome.threads.add(process.sessionRef);
      codexHome.turns.set(process.sessionRef, [
        { id: "turn-1", status: "completed", items: [userMessage(first)] },
        ...(left === "read"
          ? [{ id: "turn-2", status: "interrupted", items: [userMessage(sent)] }]
          : []),
      ]);
      codexHome.queues.set(
        process.sessionRef,
        left === "queued" ? [{ id: "q-1", clientUserMessageId: sent! }] : [],
      );
      return { daemon, thread, codexHome, sessionRef: process.sessionRef };
    });

  it.effect("takes a prompt still in Codex's queue back, and delivers it once", () =>
    Effect.gen(function* () {
      const { daemon, thread, codexHome, sessionRef } = yield* codexSentTo("queued");

      yield* dies(daemon);

      // Out of Codex's queue, so only regent's resend runs it, with the next delivery.
      expect(codexHome.queues.get(sessionRef)).toEqual([]);
      yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Then rest." });
      yield* daemon.world.drain();

      expect(daemon.fake.processes).toHaveLength(2);
      expect(daemon.fake.latest.prompts).toHaveLength(1);
      expect(daemon.fake.latest.prompts[0]).toContain("Open a PR.");
      expect(daemon.fake.latest.prompts[0]).toContain("Then rest.");
      expect(daemon.fake.latest.prompts[0]).not.toContain("may be a repeat");
      expect(daemon.fake.prompts.filter((prompt) => prompt.includes("Open a PR."))).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a prompt Codex's turns show it read no more, and continues the cut turn", () =>
    Effect.gen(function* () {
      const { daemon, thread } = yield* codexSentTo("read");

      yield* dies(daemon);

      expect(daemon.fake.processes).toHaveLength(2);
      expect(daemon.fake.latest.prompts).toHaveLength(1);
      expect(daemon.fake.latest.prompts[0]).toContain("Continue where you left off.");
      expect(daemon.fake.latest.prompts[0]).not.toContain("Open a PR.");
      expect(
        (yield* daemon.world.regent.show(thread.id)).recentMessages.find(
          (m) => m.body === "Open a PR.",
        ),
      ).toMatchObject({ status: "delivered" });
    }).pipe(Effect.scoped),
  );

  it.effect("resends as a possible repeat when the app-server can't be reached", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach({
        harness: "codex",
        settle: () => undefined,
        definitions: (builtIn) =>
          builtIn.map((definition) =>
            definition.name === "codex"
              ? makeCodexHarness({
                  appServer: () =>
                    Effect.fail(
                      new CodexError.CodexAppServerSpawnError({
                        command: "codex app-server",
                        cause: new Error("spawn codex ENOENT"),
                      }),
                    ),
                })
              : definition,
          ),
      });
      const { thread } = yield* sentTo(daemon);

      const dying = daemon.fake.latest;
      yield* dying.exit(1);
      yield* dying.released;
      // Every attempt fails, and the last gives the unknown verdict.
      yield* daemon.world.drain({ advance: true });
      yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Then rest." });
      yield* daemon.world.drain();

      expect(daemon.fake.processes).toHaveLength(2);
      expect(daemon.fake.latest.prompts).toHaveLength(1);
      expect(daemon.fake.latest.prompts[0]).toContain("[1] From the human (it may be a repeat:");
      expect(daemon.fake.latest.prompts[0]).toContain("Open a PR.");
      expect(yield* daemon.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("settling a headless Claude Thread on its transcript (#415)", () => {
  /**
   * A Claude Thread on the fake driver, whose transcripts the test writes as Claude Code does,
   * with the uuid the real driver derives from each delivery id.
   */
  const claudeThread = Effect.gen(function* () {
    const transcripts = yield* tempStateDir;
    // The fake's session refs are paths.
    const transcriptOf = (sessionRef: string) =>
      NodePath.join(transcripts, `${sessionRef.replace(/[^A-Za-z0-9-]/g, "_")}.jsonl`);
    const sent: Array<string> = [];
    const daemons = yield* restartable({
      harness: "claude",
      transcriptOf,
      // The registry entry's own reader, on the transcript.
      settle: () => undefined,
      driver: {
        promptId: (deliveryId) => {
          sent.push(deliveryId);
          return claudePromptUuid(deliveryId);
        },
      },
    });
    const { thread, process } = yield* sentTo(daemons.first);
    const row = (deliveryId: string, text: string) =>
      JSON.stringify({
        type: "user",
        message: { role: "user", content: text },
        uuid: claudePromptUuid(deliveryId),
        sessionId: process.sessionRef,
      });
    /** Writes the transcript Claude left: `read` says whether it took the sent prompt. */
    const transcript = (read: boolean) =>
      NodeFS.writeFileSync(
        transcriptOf(process.sessionRef),
        [
          row(sent[0]!, "First task."),
          read
            ? row(sent[1]!, "Open a PR.")
            : JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "x" }),
        ].join("\n") + "\n",
      );
    return { daemons, thread, transcript };
  });

  it.effect("continues a read delivery's cut turn after a crash", () =>
    Effect.gen(function* () {
      const { daemons, thread, transcript } = yield* claudeThread;
      transcript(true);

      const next = yield* daemons.crash();

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain("Continue where you left off.");
      expect(next.fake.prompts[0]).not.toContain("Open a PR.");
      const detail = yield* next.world.regent.show(thread.id);
      expect(detail.recentMessages.find((m) => m.body === "Open a PR.")).toMatchObject({
        status: "delivered",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("resends an unread delivery after a crash, with no possible-repeat note", () =>
    Effect.gen(function* () {
      const { daemons, transcript } = yield* claudeThread;
      transcript(false);

      const next = yield* daemons.crash();

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain("Open a PR.");
      expect(next.fake.prompts[0]).not.toContain(REPEAT);
    }).pipe(Effect.scoped),
  );
});

describe("settling what an attached TUI was handed, at a detach after a crash (#414)", () => {
  it.effect("settles a sent delivery, and puts back one still scheduled for the TUI", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const daemons = yield* restartable({
        settle: (delivery) => {
          asked.push(delivery.text);
          return "unread";
        },
      });
      const { first } = daemons;
      const { thread } = yield* first.idleThread;
      yield* first.world.verbs.human.attach({ thread: { ref: thread.id } });
      yield* first.world.layout.opened(1);
      const wrapper = first.wrapperFor(first.world.layout.opens[0]!.request);
      const tui = yield* wrapper.ready();
      // A pid with another start time: to the next daemon, the TUI is gone.
      yield* wrapper.startedAs(process.pid, "Thu Jan  1 00:00:00 1970");
      const pi = first.loadExtension(wrapper.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });
      yield* readOutsideDaemon(
        "the pi extension's adapter registers with the daemon over its own socket",
        first.world.regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );
      yield* first.world.verbs.human.send({ to: { ref: thread.id }, body: "Handed to the TUI." });
      yield* pi.received(1);
      yield* first.world.verbs.human.send({
        to: { ref: thread.id },
        body: "Scheduled for the TUI.",
      });
      yield* first.world.drain();

      // The crash came after the second delivery was scheduled, before its effect pushed it.
      const next = yield* daemons.crash({}, (database) => {
        const { message_id } = database
          .prepare("SELECT message_id FROM messages WHERE body = ?")
          .get("Scheduled for the TUI.") as { message_id: string };
        database
          .prepare(
            "INSERT INTO deliveries (delivery_id, thread_id, status, kind, created_at, updated_at) VALUES ('delivery:crash', ?, 'scheduled', 'prompt', 0, 0)",
          )
          .run(thread.id);
        database
          .prepare(
            "UPDATE messages SET status = 'delivering', delivery_id = 'delivery:crash' WHERE message_id = ?",
          )
          .run(message_id);
      });

      yield* next.world.drain();
      expect(asked).toEqual(["Handed to the TUI."]);
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toMatch(/Handed to the TUI\.[\s\S]*Scheduled for the TUI\./);
      expect((yield* next.world.regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );
});
