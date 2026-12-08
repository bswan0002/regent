/**
 * The user's own attach reads what the Thread sent them (#784): once its TUI has opened, every
 * unread Message that Thread sent the user is marked read. An agent's attach, and one whose TUI
 * never opens, mark nothing.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HumanReceive } from "../src/attention/operations.ts";
import { setupAttach } from "./attachFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";

type Fixture = Effect.Success<ReturnType<typeof setupAttach>>;

/** The process's Thread sends the user a Message, as its adapter does. */
const tellHuman = (fixture: Fixture, process: FakeProcess, body: string) =>
  fixture.world.dispatch(
    HumanReceive,
    {
      from: {
        threadId: process.spec.threadId,
        token: process.spec.env["REGENT_TOKEN"]!,
        session: process.sessionRef,
      },
      body,
    },
    process.spec.threadId,
  );

/** The opener's Thread attaches `threadId`, as `regent attach` from an agent's shell does. */
const agentAttach = (fixture: Fixture, opener: FakeProcess, threadId: string) =>
  fixture.world.dispatch(
    "thread.attach",
    {
      from: {
        threadId: opener.spec.threadId,
        token: opener.spec.env["REGENT_TOKEN"]!,
        session: opener.sessionRef,
      },
    },
    threadId,
  );

const unreadBodies = (fixture: Fixture) =>
  fixture.world
    .query("human.inbox", { all: false })
    .pipe(Effect.map(({ messages }) => messages.map((m) => m.body)));

describe("An attach the user asked for", () => {
  it.effect("marks the Thread's Messages to the user read once its TUI has opened", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        wrapperFor,
        world: { layout, regent, verbs, drain },
      } = fixture;
      const { thread, process } = yield* idleThread;
      const other = yield* idleThread;
      yield* tellHuman(fixture, process, "First.");
      yield* tellHuman(fixture, process, "Second.");
      yield* tellHuman(fixture, other.process, "From another Thread.");
      yield* drain();

      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      // The layout opened, and the TUI has not started: nothing is read yet.
      expect(yield* unreadBodies(fixture)).toEqual(["First.", "Second.", "From another Thread."]);

      yield* wrapper.started;
      yield* drain();
      expect(yield* unreadBodies(fixture)).toEqual(["From another Thread."]);
      expect((yield* regent.attention()).map((item) => item.summary)).toEqual([
        expect.stringContaining("From another Thread."),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("marks them read at once when the TUI an agent opened is already running", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        wrapperFor,
        world: { layout, verbs, drain },
      } = fixture;
      const { thread, process } = yield* idleThread;
      const opener = yield* idleThread;
      yield* tellHuman(fixture, process, "Unread.");
      yield* agentAttach(fixture, opener.process, thread.id);
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      yield* drain();
      expect(yield* unreadBodies(fixture)).toEqual(["Unread."]);

      const { attached } = yield* verbs.human.attach({ thread: { ref: thread.id } });
      expect(attached.outcome).not.toBe("pending");
      yield* drain();
      expect(yield* unreadBodies(fixture)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves them unread when its TUI never opens", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent, verbs, drain },
      } = fixture;
      const { thread, process } = yield* idleThread;
      yield* tellHuman(fixture, process, "Unread.");
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      // No wrapper ever reports, and the open times out.
      yield* drain({ advance: true });
      expect((yield* regent.show(thread.id)).attach).toBeNull();
      expect(yield* unreadBodies(fixture)).toEqual(["Unread."]);
    }).pipe(Effect.scoped),
  );
});

describe("An agent's attach", () => {
  it.effect("marks nothing read, even once its TUI has opened", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        wrapperFor,
        world: { layout, regent, drain },
      } = fixture;
      const { thread, process } = yield* idleThread;
      const opener = yield* idleThread;
      yield* tellHuman(fixture, process, "Unread.");
      yield* agentAttach(fixture, opener.process, thread.id);
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toMatchObject({ status: "running" });
      expect(yield* unreadBodies(fixture)).toEqual(["Unread."]);
    }).pipe(Effect.scoped),
  );
});
