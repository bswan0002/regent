/**
 * Codex's evidence reader (#416, ADR-0017) against the scripted app-server (`scriptedCodex.ts`),
 * whose queue and turns outlive each process as Codex's do on disk. A case leaves a thread as a
 * dead process left it, with the real Driver or by hand, then reads it on a fresh app-server.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type AppServerFactory, codexPromptId } from "../src/codex/CodexDriver.ts";
import type { AppServer } from "../src/codex/appServer/transport.ts";
import * as CodexError from "../src/codex/appServer/errors.ts";
import { codexEvidence } from "../src/codex/evidence.ts";
import type { EvidenceSpec, SentDelivery } from "../src/harness/HarnessDefinition.ts";
import type { CodexHome } from "./scriptedCodex.ts";
import { makeCodexHome, makeScriptedAppServers, scriptCodex } from "./scriptedCodex.ts";
import { delivering } from "./driverContract.ts";

const THREAD = "019a0000-0000-7000-8000-000000000001";

const sent = (deliveryId: string): SentDelivery => ({ deliveryId, text: "", sentAt: 0 });

const specFor = (sessionRef: string, deliveries: ReadonlyArray<SentDelivery>): EvidenceSpec => ({
  cwd: "/scripted/cwd",
  sessionRef,
  env: { CODEX_HOME: "/scripted/codex-home" },
  launchArgs: ["-c", "sqlite_home=/scripted/state"],
  mode: "headless",
  deliveries,
});

/** A Codex home holding a thread with these turns and this queue. */
const homeWith = (options: {
  readonly turns?: ReadonlyArray<{
    readonly refs: ReadonlyArray<string>;
    readonly itemsView?: "full" | "summary";
  }>;
  readonly queued?: ReadonlyArray<string>;
}): CodexHome => {
  const home = makeCodexHome();
  home.threads.add(THREAD);
  home.turns.set(
    THREAD,
    (options.turns ?? []).map((turn, index) => ({
      id: `turn-${index + 1}`,
      status: "interrupted",
      items: turn.refs.map((ref) => ({ type: "userMessage", id: `u-${ref}`, clientId: ref })),
      ...(turn.itemsView === undefined ? {} : { itemsView: turn.itemsView }),
    })),
  );
  home.queues.set(
    THREAD,
    (options.queued ?? []).map((ref, index) => ({
      id: `q-${index + 1}`,
      clientUserMessageId: ref,
    })),
  );
  return home;
};

/** Reads `home` with Codex's reader, and returns the verdicts and the app-server it asked. */
const read = (home: CodexHome, deliveries: ReadonlyArray<SentDelivery>, sessionRef = THREAD) =>
  Effect.gen(function* () {
    const servers = makeScriptedAppServers(home);
    const verdicts = yield* codexEvidence({ command: "codex", appServer: servers.factory })(
      specFor(sessionRef, deliveries),
    );
    return { verdicts, server: servers.latest };
  });

describe("Codex's evidence reader", () => {
  it.effect("reads what a dead process left: one prompt its turn read, one still queued", () =>
    Effect.gen(function* () {
      const codex = yield* scriptCodex;
      const process = yield* codex.start();
      const first = delivering("Open a PR.");
      const second = delivering("Then review it.");
      yield* process.prompt(first);
      yield* codex.harness.beginTurn;
      yield* process.prompt(second);
      const thread = codex.server.threadId();
      expect(codex.servers.home.queues.get(thread)).toHaveLength(1);
      yield* codex.harness.exit(1);

      const servers = makeScriptedAppServers(codex.servers.home);
      const opened: Array<AppServer> = [];
      const appServer: AppServerFactory = (options) =>
        servers
          .factory(options)
          .pipe(Effect.tap((server) => Effect.sync(() => opened.push(server))));
      const verdicts = yield* codexEvidence({ command: "codex", appServer })(
        specFor(thread, [sent(first.deliveryId), sent(second.deliveryId)]),
      );

      expect(verdicts).toEqual({ [first.deliveryId]: "read", [second.deliveryId]: "unread" });
      expect(codex.servers.home.queues.get(thread)).toEqual([]);
      // Never resumed: a resumed app-server would start the leftover by itself (#408).
      const methods = servers.latest.sent.map((message) => message["method"]);
      expect(methods).toEqual([
        "initialize",
        "initialized",
        "thread/queue/list",
        "thread/queue/delete",
        "thread/read",
      ]);
      // Started as the Driver starts it, with the Role's args, then stopped.
      expect(servers.latest.options).toMatchObject({
        cwd: "/scripted/cwd",
        env: { CODEX_HOME: "/scripted/codex-home" },
        args: ["-c", "sqlite_home=/scripted/state", "-c", "check_for_update_on_startup=false"],
      });
      expect(yield* opened[0]!.exited).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("deletes a prompt still queued, which was unread", () =>
    Effect.gen(function* () {
      const home = homeWith({
        turns: [{ refs: [codexPromptId("d0")] }],
        queued: [codexPromptId("d1")],
      });
      const { verdicts } = yield* read(home, [sent("d1")]);
      expect(verdicts).toEqual({ d1: "unread" });
      expect(home.queues.get(THREAD)).toEqual([]);
    }),
  );

  it.effect("counts a prompt whose delete lost the race to its turn's start as read", () =>
    Effect.gen(function* () {
      const ref = codexPromptId("d1");
      const home = homeWith({ queued: [ref] });
      // Codex starts the item between the list and the delete.
      home.answers.set("thread/queue/delete", () => {
        home.queues.set(THREAD, []);
        home.turns.get(THREAD)!.push({
          id: "turn-1",
          status: "inProgress",
          items: [{ type: "userMessage", id: "u-1", clientId: ref }],
        });
        return { result: { deleted: false } };
      });
      const { verdicts } = yield* read(home, [sent("d1")]);
      expect(verdicts).toEqual({ d1: "read" });
    }),
  );

  it.effect("counts a prompt found in the turns as read", () =>
    Effect.gen(function* () {
      const home = homeWith({
        turns: [{ refs: [codexPromptId("d1"), "tui-typed"] }, { refs: [codexPromptId("d2")] }],
      });
      const { verdicts } = yield* read(home, [sent("d1"), sent("d2")]);
      expect(verdicts).toEqual({ d1: "read", d2: "read" });
    }),
  );

  it.effect("counts a prompt in neither the queue nor the turns as unread", () =>
    Effect.gen(function* () {
      const home = homeWith({ turns: [{ refs: [codexPromptId("d0")] }] });
      const { verdicts } = yield* read(home, [sent("d1")]);
      expect(verdicts).toEqual({ d1: "unread" });
    }),
  );

  it.effect("leaves no regent prompt in the queue, and the user's own where they are", () =>
    Effect.gen(function* () {
      // d9 is no delivery the settle asks about, such as one sent before regent stored its text.
      const home = homeWith({ queued: [codexPromptId("d1"), "tui-typed", codexPromptId("d9")] });
      const { verdicts } = yield* read(home, [sent("d1")]);
      expect(verdicts).toEqual({ d1: "unread" });
      expect(home.queues.get(THREAD)).toEqual([{ id: "q-2", clientUserMessageId: "tui-typed" }]);
    }),
  );

  it.effect("can't tell when the delete lost the race and the turns don't show the prompt", () =>
    Effect.gen(function* () {
      const home = homeWith({ queued: [codexPromptId("d1")] });
      home.answers.set("thread/queue/delete", () => ({ result: { deleted: false } }));
      const { verdicts } = yield* read(home, [sent("d1")]);
      expect(verdicts).toEqual({ d1: "unknown" });
    }),
  );

  it.effect("can't tell from turns whose items Codex didn't load in full", () =>
    Effect.gen(function* () {
      const home = homeWith({ turns: [{ refs: [], itemsView: "summary" }] });
      const { verdicts } = yield* read(home, [sent("d1")]);
      expect(verdicts).toEqual({ d1: "unknown" });
    }),
  );

  it.effect("can't tell from a Codex that writes no clientId on its user messages", () =>
    Effect.gen(function* () {
      const home = homeWith({});
      home.turns.set(THREAD, [
        { id: "turn-1", status: "interrupted", items: [{ type: "userMessage", id: "u-1" }] },
      ]);
      const { verdicts } = yield* read(home, [sent("d1")]);
      expect(verdicts).toEqual({ d1: "unknown" });
    }),
  );

  it.effect("calls the session lost when Codex has no thread for it", () =>
    Effect.gen(function* () {
      const { verdicts } = yield* read(makeCodexHome(), [sent("d1")], "019a-gone");
      expect(verdicts).toEqual({ d1: "lost" });
    }),
  );

  it.effect("fails, for a retry, and calls nothing lost, when Codex has no queue methods", () =>
    Effect.gen(function* () {
      const home = homeWith({});
      home.answers.set("thread/queue/list", () => ({
        error: { code: -32601, message: "Method not found: thread/queue/list" },
      }));
      const servers = makeScriptedAppServers(home);
      const failed = yield* codexEvidence({ command: "codex", appServer: servers.factory })(
        specFor(THREAD, [sent("d1")]),
      ).pipe(Effect.flip);
      expect(failed).toMatchObject({ _tag: "DriverError" });
    }),
  );

  it.effect("fails, for a retry, when the app-server can't be reached", () =>
    Effect.gen(function* () {
      const failed = yield* codexEvidence({
        command: "codex",
        appServer: () =>
          Effect.fail(
            new CodexError.CodexAppServerSpawnError({
              command: "codex app-server",
              cause: new Error("ENOENT"),
            }),
          ),
      })(specFor(THREAD, [sent("d1")])).pipe(Effect.flip);
      expect(failed).toMatchObject({ _tag: "DriverError" });
    }),
  );
});
