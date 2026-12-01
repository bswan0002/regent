/**
 * Delivery modes `steer` and `interrupt` for Headless Threads (ticket #8), driven over the
 * Daemon socket as the CLI drives it, with a fake Driver playing the Harness.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config and Project files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { type FakeDriverOptions, makeFakeDriver } from "./fakeDriver.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { eventually, settle, waitFor } from "./probe.ts";

const MODEL = "openai-codex/gpt-6.2-sol";

let counter = 0;
const nextId = () => `cmd-${++counter}`;

const setup = (options: FakeDriverOptions = {}) =>
  Effect.gen(function* () {
    const root = yield* tempStateDir;
    const configDir = NodePath.join(root, "config");
    const alpha = NodePath.join(root, "alpha");
    NodeFS.mkdirSync(alpha, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", "alpha.toml"),
      `root = "${alpha}"\n[defaults]\nharness = "pi"\nmodel = "${MODEL}"\n`,
    );
    const fake = makeFakeDriver(options);
    const daemon = yield* bootDaemon({
      stateDir: yield* tempStateDir,
      modules: [
        makeThreadsModule({ configDir }),
        makeHeadlessModule({
          configDir,
          harnesses: makeHarnessRegistry({ drivers: { pi: fake.driver } }),
          hiddenTui: unusedHiddenTui,
        }),
      ],
    });
    const client = yield* connect(daemon.socketPath);
    const dispatch = (type: string, payload: unknown, threadId?: string) =>
      client
        .dispatch({
          commandId: nextId(),
          type,
          ...(threadId === undefined ? {} : { threadId }),
          payload,
        })
        .pipe(
          Effect.map((reply) => ("error" in (reply as object) ? reply : (reply as any).result)),
        );
    const show = (threadId: string) =>
      client
        .call({ type: "query", name: "thread.show", input: { ref: threadId } })
        .pipe(Effect.map((detail) => detail as any));
    const regent = {
      create: () =>
        dispatch("thread.create", { cwd: alpha }).pipe(
          Effect.map((view) => view as { id: string }),
        ),
      send: (threadId: string, body: string, mode?: string) =>
        dispatch(
          "message.send",
          { body, ...(mode === undefined ? {} : { deliveryMode: mode }) },
          threadId,
        ).pipe(Effect.map((sent) => sent as { messageId: string; outcome: string })),
      show,
      /** Each recent Message as [body, outcome, status], oldest first. */
      messages: (threadId: string) =>
        show(threadId).pipe(
          Effect.map((detail) =>
            [...detail.recentMessages]
              .reverse()
              .map((message: any) => [message.body, message.outcome, message.status]),
          ),
        ),
      peek: (threadId: string) => client.subscribe("thread.peek", { threadId }),
    };
    return { fake, regent };
  });

/** A Thread whose Headless process is in a turn started by a first Message. */
const busyThread = (options: FakeDriverOptions = {}) =>
  Effect.gen(function* () {
    const { fake, regent } = yield* setup(options);
    const thread = yield* regent.create();
    yield* regent.send(thread.id, "First task.");
    yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
    yield* fake.latest.startTurn;
    yield* eventually(regent.show(thread.id), (detail) => detail.recentTurns.length === 1);
    return { fake, regent, thread, process: fake.latest };
  });

describe("steer", () => {
  it.effect("delivers into the running turn and counts as steered once the Harness reads it", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process } = yield* busyThread();

      const sent = yield* regent.send(thread.id, "Use the other API.", "steer");
      expect(sent.outcome).toBe("steer-requested");
      yield* waitFor(() => process.steers.length === 1);
      expect(process.steers[0]!.text).toBe("Use the other API.");
      expect(fake.prompts).toHaveLength(1);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some(
          (m: any) =>
            m[0] === "Use the other API." && m[1] === "steer-requested" && m[2] === "delivering",
        ),
      );

      yield* process.readSteer(process.steers[0]!.ref);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some(
          (m: any) => m[0] === "Use the other API." && m[1] === "steered" && m[2] === "delivered",
        ),
      );

      // Read, so the turn's end has nothing left to deliver.
      yield* process.endTurn();
      yield* process.handled;
      yield* settle;
      expect(fake.prompts).toHaveLength(1);
      expect(process.steers).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("goes back to the Inbox when the Harness drops it unread", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process } = yield* busyThread();
      yield* regent.send(thread.id, "Steer me.", "steer");
      yield* waitFor(() => process.steers.length === 1);

      yield* process.dropInput(process.steers[0]!.ref);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m: any) => m[0] === "Steer me." && m[1] === "queued" && m[2] === "pending"),
      );

      yield* process.endTurn();
      yield* waitFor(() => fake.prompts.length === 2);
      expect(fake.prompts[1]).toBe("Steer me.");
    }).pipe(Effect.scoped),
  );

  it.effect("is queued for the next turn when the turn ends before the Harness reads it", () =>
    Effect.gen(function* () {
      const { regent, thread, process } = yield* busyThread();
      yield* regent.send(thread.id, "Too late.", "steer");
      yield* waitFor(() => process.steers.length === 1);

      yield* process.endTurn();
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m: any) => m[0] === "Too late." && m[1] === "queued"),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("counts as steered when the Harness echoes it before the steer's own reply", () =>
    Effect.gen(function* () {
      const { regent, thread, process } = yield* busyThread({ echoSteersEarly: true });
      yield* regent.send(thread.id, "Fast echo.", "steer");
      yield* waitFor(() => process.steers.length === 1);
      // The echo reaches the Supervisor while the steer has not returned yet.
      yield* settle;
      yield* process.releaseSteer;
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some(
          (m: any) => m[0] === "Fast echo." && m[1] === "steered" && m[2] === "delivered",
        ),
      );
      yield* process.endTurn();
      yield* process.handled;
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Fast echo.",
        "steered",
        "delivered",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows the change of outcome in Peek", () =>
    Effect.gen(function* () {
      const { regent, thread, process } = yield* busyThread();
      const seen: Array<any> = [];
      const peeking = yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
        Effect.forkScoped,
      );
      yield* waitFor(() => seen.length > 0);

      const sent = yield* regent.send(thread.id, "Peek at me.", "steer");
      yield* waitFor(() => process.steers.length === 1);
      yield* process.readSteer(process.steers[0]!.ref);
      yield* waitFor(() => seen.some((event) => event.type === "outcome"));
      expect(seen).toContainEqual(
        expect.objectContaining({
          type: "message",
          messageId: sent.messageId,
          outcome: "steer-requested",
        }),
      );
      expect(seen).toContainEqual(
        expect.objectContaining({ type: "steering", messageIds: [sent.messageId] }),
      );
      expect(seen).toContainEqual(
        expect.objectContaining({
          type: "outcome",
          messageIds: [sent.messageId],
          outcome: "steered",
        }),
      );
      yield* Fiber.interrupt(peeking);
    }).pipe(Effect.scoped),
  );

  it.effect("Wakes an idle Thread like any Message", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      expect((yield* regent.send(thread.id, "Hello.", "steer")).outcome).toBe("woke");
      yield* waitFor(() => fake.prompts.length === 1);
      expect(fake.prompts).toEqual(["Hello."]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes the sender's earlier waiting Messages with it, in order", () =>
    Effect.gen(function* () {
      const { regent, thread, process } = yield* busyThread();
      expect((yield* regent.send(thread.id, "Queued first.")).outcome).toBe("queued");
      expect((yield* regent.send(thread.id, "Steered second.", "steer")).outcome).toBe(
        "steer-requested",
      );
      yield* waitFor(() => process.steers.length === 1);
      expect(process.steers[0]!.text).toMatch(
        /\[1\] From ben:\nQueued first\.\n\n\[2\] From ben:\nSteered second\./,
      );
      yield* process.readSteer(process.steers[0]!.ref);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages
          .filter((m: any) => m[0] !== "First task.")
          .every((m: any) => m[1] === "steered" && m[2] === "delivered"),
      );
    }).pipe(Effect.scoped),
  );
});

describe("interrupt", () => {
  it.effect("stops the running turn, then delivers the Inbox in arrival order", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process } = yield* busyThread();
      expect((yield* regent.send(thread.id, "Earlier.")).outcome).toBe("queued");
      expect((yield* regent.send(thread.id, "Stop and do this.", "interrupt")).outcome).toBe(
        "interrupt-requested",
      );
      yield* waitFor(() => process.interrupts === 1);
      expect(fake.prompts).toHaveLength(1);

      // The Harness ends the turn as it acknowledges.
      yield* process.endTurn("interrupted");
      yield* waitFor(() => fake.prompts.length === 2);
      expect(fake.prompts[1]).toMatch(
        /\[1\] From ben:\nEarlier\.\n\n\[2\] From ben:\nStop and do this\./,
      );
      expect(fake.processes).toHaveLength(1);
      const detail = yield* eventually(regent.show(thread.id), (detail) =>
        detail.recentMessages.some(
          (m: any) => m.body === "Stop and do this." && m.outcome === "interrupted",
        ),
      );
      expect(detail.recentTurns[detail.recentTurns.length - 1]).toMatchObject({
        status: "interrupted",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("kills a Harness that never acknowledges, and delivers through a new process", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process } = yield* busyThread({ holdInterrupts: true });
      yield* regent.send(thread.id, "Urgent.", "interrupt");
      yield* waitFor(() => process.interrupts === 1);
      yield* settle;
      expect(process.stopRequested).toBe(false);

      // The timer may be scheduled after the clock first moves: step on each poll, without overshooting.
      yield* TestClock.adjust("15 seconds");
      yield* waitFor(() => process.exited, { advance: "1 second" });
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
      expect(fake.latest.prompts).toEqual(["Urgent."]);
      const detail = yield* eventually(regent.show(thread.id), (detail) =>
        detail.recentMessages.some((m: any) => m.body === "Urgent." && m.outcome === "interrupted"),
      );
      expect(detail.recentTurns.at(-1)).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("records the Message as queued when the turn ends before the interrupt lands", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process } = yield* busyThread({ holdInterrupts: true });
      yield* regent.send(thread.id, "Too slow.", "interrupt");
      yield* waitFor(() => process.interrupts === 1);
      yield* process.endTurn("completed", "Done anyway.");
      yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0].status === "completed",
      );
      // The Thread's effects run in order: its next delivery waits for the interrupt to settle.
      yield* process.ackInterrupt;
      yield* waitFor(() => fake.prompts.length === 2);
      const messages = yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m: any) => m[0] === "Too slow." && m[1] === "queued"),
      );
      expect(messages).toContainEqual(["Too slow.", "queued", "delivering"]);
    }).pipe(Effect.scoped),
  );

  it.effect("Wakes an idle Thread like any Message", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      expect((yield* regent.send(thread.id, "Hello.", "interrupt")).outcome).toBe("woke");
      yield* waitFor(() => fake.prompts.length === 1);
      expect(fake.processes[0]!.interrupts).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("queues behind a prompt still on its way, when there is no turn to stop yet", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "Start.");
      yield* waitFor(() => fake.prompts.length === 1);
      // Accepted, but the Harness has not started its turn.
      expect(yield* regent.send(thread.id, "Now!", "interrupt")).toMatchObject({
        outcome: "queued",
        fallback: expect.stringMatching(/no turn is running yet/),
      });
      expect(yield* regent.send(thread.id, "Steer!", "steer")).toMatchObject({
        outcome: "queued",
        fallback: expect.stringMatching(/no turn is running yet/),
      });
      expect(yield* regent.send(thread.id, "Plain.")).not.toHaveProperty("fallback");
    }).pipe(Effect.scoped),
  );
});
