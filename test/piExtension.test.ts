/**
 * The pi adapter extension, loaded into a fake pi API as pi loads it (t3code's
 * `mcpBridge.testkit.ts` pattern), against an in-process daemon.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  makeExtension,
  type PiContext,
  type PiExtensionApi,
  type PiTool,
} from "../src/adapters/pi/extension.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { setupMessaging } from "./messagingFixture.ts";

const fakePi = (sessionFile: string) => {
  const tools = new Map<string, PiTool>();
  const handlers = new Map<string, Array<(event: unknown, ctx: PiContext) => unknown>>();
  const notices: Array<string> = [];
  const ctx: PiContext = {
    sessionManager: { getSessionFile: () => sessionFile },
    ui: { notify: (message) => notices.push(message) },
  };
  const api: PiExtensionApi = {
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool) => {
      // pi keeps the first registration of a name.
      if (!tools.has(tool.name)) tools.set(tool.name, tool);
    },
  };
  const emit = (event: string) =>
    Effect.promise(() =>
      Promise.all((handlers.get(event) ?? []).map((handler) => handler({}, ctx))),
    );
  const call = (name: string, params: Record<string, unknown>) =>
    Effect.promise(() => tools.get(name)!.execute("call-1", params, undefined, undefined, ctx));
  return { api, tools, notices, emit, call };
};

const envOf = (socketPath: string, process: FakeProcess) => ({
  REGENT_THREAD: process.spec.threadId,
  REGENT_TOKEN: process.spec.env["REGENT_TOKEN"]!,
  REGENT_SOCKET: socketPath,
});

describe("the pi adapter extension", () => {
  it.effect("registers every regent tool up front and sends as its Thread", () =>
    Effect.gen(function* () {
      const { fake, verbs, wake, socketPath, drain } = yield* setupMessaging;
      const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
      const b = (yield* verbs.human.create({ where: { project: "alpha" }, name: "b" })).thread;
      const processA = yield* wake(a.id);
      const pi = fakePi(processA.sessionRef);
      makeExtension(envOf(socketPath, processA))(pi.api);

      expect([...pi.tools.values()].map((tool) => [tool.name, tool.exposure])).toEqual([
        ["regent_send", "direct"],
        ["regent_threads", "direct"],
        ["regent_delegate", "direct"],
        ["regent_roles", "direct"],
        ["regent_request", "direct"],
        ["regent_ask", "direct"],
        ["regent_answer", "direct"],
        ["regent_cancel", "direct"],
        ["regent_stop", "direct"],
        ["regent_fail", "direct"],
        ["regent_wait", "direct"],
      ]);
      yield* pi.emit("session_start");
      expect(pi.notices).toEqual([]);

      const listed = yield* pi.call("regent_threads", {});
      expect(listed.content[0]!.text).toContain("- b: pi, headless, idle");
      const sent = yield* pi.call("regent_send", { to: "b", body: "From pi a." });
      expect(sent).toMatchObject({ content: [{ text: expect.stringMatching(/^Delivered: b/) }] });
      expect(sent.isError).toBeUndefined();
      yield* drain();
      expect(fake.processes.some((p) => p.spec.threadId === b.id && p.prompts.length === 1)).toBe(
        true,
      );
      yield* pi.emit("session_shutdown");
    }).pipe(Effect.scoped),
  );

  it.effect("does nothing in a session regent did not launch", () =>
    Effect.sync(() => {
      const pi = fakePi("/sessions/own.jsonl");
      makeExtension({})(pi.api);
      expect(pi.tools.size).toBe(0);
    }),
  );

  it.effect(
    "goes inert at session start on a protocol mismatch, and raises an attention item",
    () =>
      Effect.gen(function* () {
        const { notifier, verbs, wake, socketPath } = yield* setupMessaging;
        const a = (yield* verbs.human.create({ where: { project: "alpha" }, name: "a" })).thread;
        const processA = yield* wake(a.id);
        const pi = fakePi(processA.sessionRef);
        makeExtension(envOf(socketPath, processA), { protocol: 1 })(pi.api);
        yield* pi.emit("session_start");
        expect(pi.notices).toEqual([
          expect.stringMatching(/^regent: inert: The daemon speaks protocol/),
        ]);
        expect(yield* notifier.next).toMatchObject({ kind: "adapter-mismatch", thread: "alpha/a" });
        const sent = yield* pi.call("regent_send", { to: "human", body: "hi" });
        expect(sent.isError).toBe(true);
      }).pipe(Effect.scoped),
  );
});
