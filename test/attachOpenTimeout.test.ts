/**
 * An attach whose open timeout fires as its TUI starts (#521). The timeout gives up only an attach
 * no wrapper has claimed. One a wrapper has claimed stays attached until the wrapper reports its
 * TUI's exit, or the pid watch finds the wrapper gone, so the Thread never reads as headless while
 * a TUI may run for it, and `regent detach` and `regent archive` still see the attach.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AttachClaimable, AttachInstructions } from "../src/attach/operations.ts";
import { setupAttach } from "./attachFixture.ts";
import { looseCommand } from "./harness.ts";

/** The attach's open timeout (`OPEN_TIMEOUT` in `src/attach/AttachModule.ts`). */
const OPEN_TIMEOUT = "60 seconds";

/** An idle Thread whose layout's wrapper has claimed the attach but not yet started its TUI. */
const claimedNotStarted = Effect.gen(function* () {
  const fixture = yield* setupAttach();
  const {
    idleThread,
    wrapperFor,
    world: { layout, verbs, drain },
  } = fixture;
  const { thread } = yield* idleThread;
  yield* verbs.human.attach({ thread: { ref: thread.id } });
  // The layout runs before the handoff (#501); its wrapper claims the attach once that ends.
  yield* layout.opened(1);
  const wrapper = wrapperFor(layout.opens[0]!.request);
  yield* wrapper.ready();
  yield* drain();
  return { ...fixture, thread, wrapper };
});

describe("an attach's open timeout", () => {
  it.effect("keeps an attach its wrapper claimed, and the TUI that starts late runs attached", () =>
    Effect.gen(function* () {
      const {
        thread,
        wrapper,
        world: { regent, drain },
      } = yield* claimedNotStarted;
      yield* TestClock.adjust(OPEN_TIMEOUT);
      yield* drain();

      expect(yield* regent.attention()).toEqual([]);
      const opening = yield* regent.show(thread.id);
      expect(opening.mode).not.toBe("headless");
      expect(opening.attach).toMatchObject({ status: "opening" });
      expect(opening.lease).toMatchObject({ holder: "attached", pid: process.pid });

      yield* wrapper.started;
      yield* drain();
      const running = yield* regent.show(thread.id);
      expect(running.attach).toMatchObject({ status: "running" });
      expect(running.lease).toMatchObject({ holder: "attached" });
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("never detaches a TUI that starts exactly as the timeout fires", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        wrapper,
        world: { regent, dispatch, drain },
      } = yield* claimedNotStarted;
      // The timeout read the attach as opening, then the TUI's start committed before its abort.
      yield* wrapper.started;
      yield* dispatch(
        looseCommand("attach.abort"),
        {
          attachId: wrapper.attachId,
          reason: "the layout did not start the TUI within 1m",
          layoutFailed: true,
          ifUnclaimed: true,
        },
        thread.id,
      );
      yield* drain();

      const detail = yield* regent.show(thread.id);
      expect(detail.attach).toMatchObject({ status: "running" });
      expect(detail.lease).toMatchObject({ holder: "attached" });
      expect(yield* regent.attention()).toEqual([]);
      // No headless process started beside the TUI.
      expect(fake.processes).toHaveLength(1);

      // And as the timer itself fires.
      yield* TestClock.adjust(OPEN_TIMEOUT);
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toMatchObject({ status: "running" });
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves regent detach and regent archive to wait for the late TUI's exit", () =>
    Effect.gen(function* () {
      const {
        thread,
        wrapper,
        world: { regent, verbs, drain, subscribe },
      } = yield* claimedNotStarted;
      yield* TestClock.adjust(OPEN_TIMEOUT);
      yield* drain();

      const archiving = yield* verbs.human
        .archive({ thread: { ref: thread.id } })
        .pipe(Effect.forkScoped);
      // The archive closes the attach before its TUI has started, and says so to its wrapper.
      expect(
        yield* subscribe(AttachInstructions, {
          threadId: thread.id,
          attachId: wrapper.attachId,
          token: wrapper.env.REGENT_TOKEN,
        }).pipe(Stream.runHead),
      ).toEqual(Option.some({ instruction: "close" }));
      const closing = yield* regent.show(thread.id);
      expect(closing.archivedAt).toBeNull();
      expect(closing.attach).toMatchObject({ status: "opening", closingBy: "human" });
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached.outcome).toBe(
        "closing",
      );

      // The late TUI starts, is closed, and its exit detaches the Thread.
      yield* wrapper.started;
      yield* wrapper.closed;
      expect((yield* regent.show(thread.id)).archivedAt).toBeNull();
      yield* wrapper.exited(0);
      const { archived, detached } = yield* Fiber.join(archiving);
      expect(detached).toEqual([{ id: thread.id, thread: `alpha:${thread.name}` }]);
      expect(archived.archived.map((view) => view.id)).toEqual([thread.id]);
      yield* drain();
      expect(yield* regent.show(thread.id)).toMatchObject({ mode: "headless", attach: null });
    }).pipe(Effect.scoped),
  );

  it.effect("ends an attach whose wrapper died before it started the TUI", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        world: { regent, dispatch, subscribe, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      // `regent attach --here`, whose process is gone by the time the timeout fires.
      const { attachId } = yield* dispatch("thread.attach", { here: true }, thread.id);
      if (attachId === undefined) throw new Error("A --here attach names its attach.");
      yield* subscribe(AttachClaimable, { threadId: thread.id, attachId }).pipe(Stream.runHead);
      yield* dispatch(
        "attach.wrapper-ready",
        { attachId, token: "late", pid: 2_147_483_000, processStart: "never" },
        thread.id,
      );
      yield* drain();
      const claimed = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust("59 seconds");
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toMatchObject({ status: "opening" });
      yield* TestClock.adjust("1 second");
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toMatchObject({ status: "opening" });

      // The timeout starts the pid watch, which sees the wrapper gone on its first run, 2 s on,
      // and ends the attach on its second.
      yield* drain({ advance: true });
      expect(yield* Clock.currentTimeMillis).toBe(claimed + 64_000);
      const detail = yield* regent.show(thread.id);
      expect(detail).toMatchObject({ mode: "headless", attach: null, lease: null });
      expect(fake.processes).toHaveLength(1);
      // The user ran the wrapper themselves, so no layout failed.
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
