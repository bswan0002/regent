/**
 * The real wrapper's `runTui` around a fake TUI, at socket level (#735): what `regent attach
 * --here` does once it has claimed the attach. A refused start report closes the TUI (#521), the
 * exit report is retried on its idempotent command id until it lands, and `regent detach`'s close
 * reaches the TUI through `listenForClose`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { AttachExited, AttachStarted } from "../src/attach/operations.ts";
import { claimHere, runTui } from "../src/attach/wrapper.ts";
import { ConnectionLost } from "../src/client/Connection.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import { makeFakeTui, recordingConnection, setupAttach } from "./attachFixture.ts";
import { looseCommand } from "./harness.ts";

describe("the wrapper's run of its TUI", () => {
  it.effect("closes the TUI when the daemon refuses its start, as the attach is over", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        here,
        world: { regent, dispatch, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const wrapper = here(thread.id);
      yield* wrapper.ready();
      // The attach ends after the wrapper claimed it, before its TUI starts.
      yield* dispatch(
        looseCommand("attach.abort"),
        { attachId: wrapper.attachId, reason: "the test ended it" },
        thread.id,
      );
      yield* drain();

      expect(yield* wrapper.started).toMatchObject({
        error: { message: expect.stringContaining("This attach is over") },
      });
      yield* wrapper.closed;
      // Its exit report is refused too, and the wrapper gives up on it at once.
      expect(yield* wrapper.exited(129)).toMatchObject({ error: expect.anything() });
      expect((yield* regent.show(thread.id)).attach).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("retries an exit report whose connection was lost, on the same command id", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { client, socketPath, regent, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const claimed = yield* claimHere(client, thread.id, { block: "block:test" });
      if (claimed._tag !== "Claimed") throw new Error(`Not claimed: ${claimed._tag}`);
      const lost = yield* Deferred.make<void>();
      const commandIds: Array<string | undefined> = [];
      // The first exit report reaches the daemon, and its connection closes before the reply.
      const reports = recordingConnection(socketPath, (daemon) => ({
        ...daemon,
        dispatchReply: (operation, payload, options) => {
          if (operation.name !== AttachExited.name) {
            return daemon.dispatchReply(operation, payload, options);
          }
          commandIds.push(options?.commandId);
          return commandIds.length > 1
            ? daemon.dispatchReply(operation, payload, options)
            : daemon
                .dispatchReply(operation, payload, options)
                .pipe(
                  Effect.andThen(Deferred.succeed(lost, undefined)),
                  Effect.andThen(Effect.fail(new ConnectionLost({ socketPath }))),
                );
        },
      }));
      const tui = makeFakeTui();
      const running = yield* runTui(claimed, reports.connection, tui.run).pipe(Effect.forkScoped);
      yield* tui.start(process.pid, processStart(process.pid)!);
      expect(yield* reports.first(AttachStarted.name)).toMatchObject({ replayed: false });

      yield* tui.exit({ code: 0, signal: null });
      yield* Deferred.await(lost);
      // The wrapper waits a second on its own clock, then reports again on a new connection.
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(running)).toEqual({ code: 0, signal: null });
      expect(commandIds).toHaveLength(2);
      expect(commandIds[1]).toBe(commandIds[0]);
      expect(reports.replies(AttachExited.name)).toEqual([
        expect.objectContaining({ replayed: true }),
      ]);
      yield* drain();
      expect(yield* regent.show(thread.id)).toMatchObject({ mode: "headless", attach: null });
    }).pipe(Effect.scoped),
  );

  it.effect("closes the TUI on regent detach, and its exit detaches the Thread", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        here,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const wrapper = here(thread.id);
      yield* wrapper.ready();
      expect(yield* wrapper.started).toMatchObject({ replayed: false });

      yield* verbs.human.detach({ thread: { ref: thread.id } });
      yield* wrapper.closed;
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("human");
      expect(yield* wrapper.exited(129)).toMatchObject({ replayed: false });
      yield* drain();
      expect(yield* regent.show(thread.id)).toMatchObject({ mode: "headless", attach: null });
    }).pipe(Effect.scoped),
  );
});
