/**
 * The real wrapper's `runTui` around a fake TUI, at socket level (#735): what `regent attach
 * --here` does once it has claimed the attach. Its real TUI process's gate (#737) runs a shell.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The gate's test reads what the real child wrote.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { AttachExited, AttachStarted, AttachWrapperReady } from "../src/attach/operations.ts";
import { claimHere, GATE_ABANDONED, runChild, runTui } from "../src/attach/wrapper.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import { makeFakeTui, recordingConnection, setupAttach } from "./attachFixture.ts";
import { looseCommand } from "./harness.ts";
import { socketProxy } from "./socketProxy.ts";

describe("the wrapper's run of its TUI", () => {
  it.effect("never runs the TUI when the daemon refuses its start, as the attach is over", () =>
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
      // Its process exits at the gate, and that exit's report is refused too, at once.
      expect(yield* wrapper.exited()).toMatchObject({ error: expect.anything() });
      expect(wrapper.ran).toBe(false);
      expect((yield* regent.show(thread.id)).attach).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("never runs the TUI when its wrapper is killed before the start is recorded", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        world: { client, socketPath, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      // The wrapper claims as a process that is gone by the time the daemon looks (#737).
      const claimed = yield* claimHere(
        {
          ...client,
          dispatch: (operation, payload, options) =>
            client.dispatch(
              operation,
              operation.name === AttachWrapperReady.name
                ? { ...(payload as object), pid: 2_147_483_000, processStart: "never" }
                : payload,
              options,
            ),
        },
        thread.id,
        { block: "block:test" },
      );
      if (claimed._tag !== "Claimed") throw new Error(`Not claimed: ${claimed._tag}`);
      // The start report never lands: SIGKILL takes the wrapper while it is under way.
      const reporting = yield* Deferred.make<void>();
      const reports = recordingConnection(socketPath, (daemon) => ({
        ...daemon,
        dispatchReply: (operation, payload, options) =>
          operation.name === AttachStarted.name
            ? Deferred.succeed(reporting, undefined).pipe(Effect.andThen(Effect.never))
            : daemon.dispatchReply(operation, payload, options),
      }));
      const tui = makeFakeTui();
      const wrapper = yield* runTui(claimed, reports.connection, tui.run).pipe(Effect.forkScoped);
      yield* tui.start(2_147_483_001, "never");
      yield* Deferred.await(reporting);
      yield* Fiber.interrupt(wrapper);

      // The open timeout starts the pid watch, which sees the wrapper gone and ends the attach.
      yield* drain({ advance: true });
      expect(yield* regent.show(thread.id)).toMatchObject({ mode: "headless", attach: null });
      yield* verbs.human.send({ to: { ref: thread.id }, body: "After the attach." });
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      // The Thread runs headless again, and no TUI ran beside it with its token.
      expect(tui.ran).toBe(false);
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
      const proxy = yield* socketProxy(socketPath);
      const lost = yield* Deferred.make<void>();
      const commandIds: Array<string | undefined> = [];
      // The first exit report reaches the daemon, and its connection closes under the reply.
      const reports = recordingConnection(proxy.path, (daemon) => ({
        ...daemon,
        dispatchReply: (operation, payload, options) =>
          Effect.suspend(() => {
            if (operation.name !== AttachExited.name) {
              return daemon.dispatchReply(operation, payload, options);
            }
            commandIds.push(options?.commandId);
            if (commandIds.length === 1) proxy.cutAtNext({ forward: false });
            return daemon
              .dispatchReply(operation, payload, options)
              .pipe(
                Effect.tapError((error) =>
                  error._tag === "ConnectionLost" ? Deferred.succeed(lost, undefined) : Effect.void,
                ),
              );
          }),
      }));
      const tui = makeFakeTui();
      const running = yield* runTui(claimed, reports.connection, tui.run).pipe(Effect.forkScoped);
      yield* tui.start(process.pid, processStart(process.pid)!);
      expect(yield* reports.first(AttachStarted.name)).toMatchObject({ replayed: false });

      yield* tui.exit({ code: 0, signal: null });
      yield* Deferred.await(lost);
      proxy.release();
      // The wrapper waits a second on its own clock, then reports again on a new connection.
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(running)).toEqual({ code: 0, signal: null });
      expect(commandIds).toHaveLength(2);
      expect(commandIds[1]).toBe(commandIds[0]);
      expect(reports.replies(AttachExited.name)).toEqual([
        { failed: expect.objectContaining({ _tag: "ConnectionLost" }) },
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
      expect(wrapper.ran).toBe(true);
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("human");
      expect(yield* wrapper.exited(129)).toMatchObject({ replayed: false });
      yield* drain();
      expect(yield* regent.show(thread.id)).toMatchObject({ mode: "headless", attach: null });
    }).pipe(Effect.scoped),
  );
});

describe("the TUI's process", () => {
  /** A TUI that writes its own pid to a file and exits. */
  const writesItsPid = Effect.sync(() => {
    const marker = NodePath.join(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gate-")),
      "pid",
    );
    return {
      marker,
      launch: { command: "/bin/sh", args: ["-c", 'echo $$ > "$0"', marker], cwd: NodeOS.tmpdir() },
    };
  });

  it.effect("runs the TUI's program only once let past its gate, on the same pid", () =>
    Effect.gen(function* () {
      const { marker, launch } = yield* writesItsPid;
      const tui = yield* runChild(launch, { PATH: "/usr/bin:/bin" });
      expect(tui.processStart).not.toBe("");
      yield* tui.begin;
      expect(yield* tui.exited).toEqual({ code: 0, signal: null });
      expect(NodeFS.readFileSync(marker, "utf8").trim()).toBe(String(tui.pid));
    }),
  );

  it.effect(
    "exits without running the TUI's program when its gate closes, as at the wrapper's death",
    () =>
      Effect.gen(function* () {
        const { marker, launch } = yield* writesItsPid;
        const tui = yield* runChild(launch, { PATH: "/usr/bin:/bin" });
        yield* tui.abandon;
        expect(yield* tui.exited).toEqual({ code: GATE_ABANDONED, signal: null });
        expect(NodeFS.existsSync(marker)).toBe(false);
      }),
  );

  it.effect("fails before it starts a process when the TUI's command is not found", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(
        runChild(
          { command: "regent-no-such-tui", args: [], cwd: NodeOS.tmpdir() },
          { PATH: "/usr/bin:/bin" },
        ),
      );
      expect(failed.message).toBe("regent-no-such-tui: command not found");
    }),
  );
});
