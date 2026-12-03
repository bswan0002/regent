/**
 * Headless Codex Threads (ADR-0012), driven over the Daemon socket as the CLI and the Adapters
 * drive it, with the fake Driver playing Codex, pi, and Claude. The real Codex Driver is tested
 * against a fake app-server in `codexDriver.test.ts`; the Codex Adapter here is the real MCP
 * server, run as Codex runs it: a subprocess a real MCP client speaks to.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write a real config file and spawn the Adapter.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { DeliveryMode } from "../src/headless/operations.ts";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import { makeCodexDriver } from "../src/codex/CodexDriver.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { setupMessaging } from "./messagingFixture.ts";
import { makeWorld } from "./world.ts";

const ADAPTER = NodePath.resolve(import.meta.dirname, "../src/adapters/codex/main.ts");

const CODEX = { harness: "codex", model: "gpt-6-luna@low" };

/** The env the Codex Driver puts in the thread's `mcp_servers.regent` config. */
const adapterEnv = (socketPath: string, process: FakeProcess): Record<string, string> => ({
  ...PATH_ENV,
  REGENT_THREAD: process.spec.threadId,
  REGENT_TOKEN: process.spec.env["REGENT_TOKEN"]!,
  REGENT_SOCKET: socketPath,
  REGENT_HEADLESS: "1",
});

/** PATH for the Adapter subprocess, read once outside any Effect. */
const PATH_ENV = { PATH: process.env["PATH"] ?? "" };

const startAdapter = (env: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const client = new Client({ name: "codex-test", version: "0" });
      await client.connect(
        new StdioClientTransport({ command: process.execPath, args: [ADAPTER], env }),
      );
      return client;
    }),
    (client) => Effect.promise(() => client.close()),
  );

/** A tool call as Codex makes it: the calling thread's id in `x-codex-turn-metadata`. */
const call = (
  client: Client,
  name: string,
  args: Record<string, unknown>,
  codexThread: string | undefined,
) =>
  Effect.promise(() =>
    client.callTool({
      name,
      arguments: args,
      ...(codexThread === undefined
        ? {}
        : {
            _meta: {
              "x-codex-turn-metadata": { thread_id: codexThread, turn_trigger: "regent" },
            },
          }),
    }),
  ).pipe(
    Effect.map((result) => ({
      text: (result as { content: Array<{ text: string }> }).content[0]?.text ?? "",
      isError: result.isError === true,
    })),
  );

describe("a Headless Codex Thread", () => {
  it.effect("is created by `regent new --harness codex`, and Wakes", () =>
    Effect.gen(function* () {
      const { verbs, wake } = yield* setupMessaging;
      const created = (yield* verbs.ben.create({
        where: { project: "alpha" },
        name: "cx",
        ...CODEX,
      })).thread;
      expect(created).toMatchObject({ harness: "codex", model: "gpt-6-luna@low" });

      const process = yield* wake(created.id);
      expect(process.spec).toMatchObject({ model: "gpt-6-luna@low", permissionMode: "auto" });
      expect(process.prompts[0]).toContain("Start.");
    }).pipe(Effect.scoped),
  );

  it.effect("queues, steers, and interrupts its running turn", () =>
    Effect.gen(function* () {
      const { regent, verbs, wake, dispatch, drain } = yield* setupMessaging;
      const send = (body: string, deliveryMode: DeliveryMode) =>
        dispatch("message.send", { body, deliveryMode }, cx.id);
      const cx = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "cx", ...CODEX }))
        .thread;
      const process = yield* wake(cx.id);
      yield* process.startTurn;
      yield* process.handled;
      yield* drain();
      expect((yield* regent.show(cx.id)).recentTurns).toHaveLength(1);

      const steered = yield* send("Now.", "steer");
      expect(steered).toMatchObject({ outcome: "steer-requested" });
      yield* drain();
      expect(process.steers).toHaveLength(1);
      expect(process.steers[0]!.text).toContain("Now.");
      expect((yield* verbs.ben.send({ to: { ref: cx.id }, body: "Later." })).sent).toMatchObject({
        outcome: "queued",
      });

      expect(yield* send("Stop.", "interrupt")).toMatchObject({
        outcome: "interrupt-requested",
      });
      yield* drain();
      expect(process.interrupts).toBe(1);
      yield* process.endTurn("interrupted");
      yield* process.handled;
      yield* drain();
      // The turn's end delivers what waited, in arrival order.
      expect(process.prompts).toHaveLength(2);
      expect(process.prompts[1]).toContain("Later.");
      expect(process.prompts[1]).toContain("Stop.");
      expect(process.prompts[1]!.indexOf("Later.")).toBeLessThan(
        process.prompts[1]!.indexOf("Stop."),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("records a turn Ben typed as his, which resets the Wake budget", () =>
    Effect.gen(function* () {
      const fixture = yield* setupMessaging;
      const { regent, verbs, wake, linkOf, drain } = fixture;
      NodeFS.writeFileSync(NodePath.join(fixture.configDir, "config.toml"), "wake_budget = 1\n");
      const a = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "a" })).thread;
      const cx = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "cx", ...CODEX }))
        .thread;
      const processA = yield* wake(a.id);
      const processCx = yield* wake(cx.id);
      yield* processCx.startTurn;
      yield* processCx.endTurn("completed");
      yield* processCx.handled;
      const linkA = yield* linkOf(processA);

      yield* linkA.send({ to: "cx", body: "one" });
      yield* drain();
      expect(processCx.prompts).toHaveLength(2);
      yield* processCx.startTurn;
      yield* processCx.endTurn("completed");
      yield* processCx.handled;
      yield* linkA.send({ to: "cx", body: "held" });
      expect(yield* regent.show(cx.id)).toMatchObject({ wakeBudgetLeft: 0, heldCount: 1 });

      yield* processCx.startTurnByBen;
      yield* processCx.handled;
      const detail = yield* regent.show(cx.id);
      expect(detail).toMatchObject({ wakeBudgetLeft: 1, heldCount: 0 });
      expect(detail.recentTurns[0]).toMatchObject({ origin: "ben", status: "open" });
    }).pipe(Effect.scoped),
  );

  it.effect("raises an Attention item for a Codex Approval while Headless", () =>
    Effect.gen(function* () {
      const { regent, verbs, wake, notifier } = yield* setupMessaging;
      const cx = (yield* verbs.ben.create({
        where: { project: "alpha" },
        name: "cx",
        ...CODEX,
        permissionMode: "manual",
      })).thread;
      const process = yield* wake(cx.id);
      expect(process.spec.permissionMode).toBe("manual");
      yield* process.startTurn;
      yield* process.requestApproval({
        requestId: "1000",
        tool: "command",
        input: { command: "rm -rf build", cwd: "/w" },
        title: "Codex wants to run: rm -rf build",
      });
      yield* process.handled;
      expect(yield* notifier.next).toMatchObject({
        kind: "approval-pending",
        threadId: cx.id,
        summary: expect.stringContaining("command: rm -rf build"),
      });
      expect((yield* regent.show(cx.id)).turnState).toBe("blocked-on-approval");
    }).pipe(Effect.scoped),
  );
});

/** Reads until `check` passes, on the live clock: the real Codex Driver runs a real process. */
const liveEventually = <A, E>(read: Effect.Effect<A, E>, check: (value: A) => boolean) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + 10_000;
    // oxlint-disable-next-line regent/no-polling-loop-in-tests -- the fake app-server is a real subprocess, which signals nothing to await.
    while (true) {
      const value = yield* read;
      if (check(value)) return value;
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* Effect.die(new Error("the awaited state never came"));
      }
      // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the poll interval for a real subprocess (see above).
      yield* Effect.sleep("10 millis");
    }
  });

describe("a Headless Codex Thread on the real Codex Driver", () => {
  // Codex settles a pending request when a turn ends, and the Driver reports it withdrawn, so
  // the Turn ledger leaves Codex's Approvals to it (#93, story 18).
  it.live("expires an Approval still pending when its turn is interrupted", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        projects: { alpha: "" },
        drivers: (fakes) => ({
          pi: fakes.pi.driver,
          claude: fakes.claude.driver,
          codex: makeCodexDriver({
            command: NodePath.join(import.meta.dirname, "fixtures", "fake-codex.ts"),
            adapter: { command: "/usr/bin/true", args: [] },
          }),
        }),
      });
      const cx = yield* world.dispatch("thread.create", {
        project: "alpha",
        name: "cx",
        ...CODEX,
        permissionMode: "manual",
      });
      yield* world.verbs.ben.send({ to: { ref: cx.id }, body: "approve-cut" });
      yield* liveEventually(
        world.regent.show(cx.id),
        (detail) => detail.turnState === "blocked-on-approval",
      );
      const detail = yield* liveEventually(
        world.regent.show(cx.id),
        (detail) => detail.recentTurns[0]?.status === "interrupted",
      );
      expect(detail.turnState).not.toBe("blocked-on-approval");
      const items = yield* world.regent.attention();
      expect(items.find((item: any) => item.kind === "approval-expired")).toMatchObject({
        threadId: cx.id,
      });
      expect(items.some((item: any) => item.kind === "approval-pending")).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("the Codex Adapter", () => {
  it.effect(
    "lets a Codex Thread exchange Messages with Claude and pi Threads through the regent tools",
    () =>
      Effect.gen(function* () {
        const { fake, verbs, wake, linkOf, socketPath, drain } = yield* setupMessaging;
        const cx = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "cx", ...CODEX }))
          .thread;
        const pi = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "pi-one" }))
          .thread;
        const claude = (yield* verbs.ben.create({
          where: { project: "alpha" },
          name: "cl",
          harness: "claude",
          model: "opus",
        })).thread;
        const processCx = yield* wake(cx.id);
        const client = yield* startAdapter(adapterEnv(socketPath, processCx));

        expect(client.getInstructions()).toContain("regent_send");
        const { tools } = yield* Effect.promise(() => client.listTools());
        // The tools every Adapter registers (#44, "Agent tools added").
        expect(tools.map((tool) => tool.name)).toEqual(
          AgentLink.agentTools(undefined).map((tool) => tool.name),
        );
        expect(tools.map((tool) => tool.name)).toContain("regent_delegate");

        const listed = yield* call(client, "regent_threads", {}, processCx.sessionRef);
        expect(listed.text).toContain("- cx (you): codex");
        expect(listed.text).toContain("- cl: claude");

        for (const target of [pi, claude]) {
          const sent = yield* call(
            client,
            "regent_send",
            { to: target.name, body: `Hello ${target.name}, from cx.` },
            processCx.sessionRef,
          );
          expect(sent).toMatchObject({ isError: false });
          expect(sent.text).toMatch(/^Delivered: .* was idle and woke/);
          yield* drain();
          expect(
            fake.processes.some(
              (p) =>
                p.spec.threadId === target.id && p.prompts.at(-1)?.includes("from cx.") === true,
            ),
          ).toBe(true);
        }
        const piProcess = fake.processes.find((p) => p.spec.threadId === pi.id)!;
        expect(piProcess.prompts[0]).toContain('[regent: Thread "cx" in Project "alpha" sent this');

        // And back: the pi Thread answers the Codex Thread, which Wakes to read it.
        yield* processCx.startTurn;
        yield* processCx.endTurn("completed");
        yield* processCx.handled;
        const linkPi = yield* linkOf(piProcess);
        expect(yield* linkPi.send({ to: "cx", body: "Hi cx." })).toMatchObject({ isError: false });
        yield* drain();
        expect(processCx.prompts.at(-1)).toContain("Hi cx.");
      }).pipe(Effect.scoped),
  );

  it.effect("refuses a call from another Codex thread, or one with no thread id", () =>
    Effect.gen(function* () {
      const { regent, verbs, wake, socketPath } = yield* setupMessaging;
      const cx = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "cx", ...CODEX }))
        .thread;
      const processCx = yield* wake(cx.id);
      const client = yield* startAdapter(adapterEnv(socketPath, processCx));

      const anonymous = yield* call(client, "regent_threads", {}, undefined);
      expect(anonymous.isError).toBe(true);
      expect(anonymous.text).toContain("which Codex thread made this call");

      // A nested `codex` in the agent's shell inherits the token but calls as its own thread.
      const send = { to: "ben", body: "Pretending to be cx." };
      const nested = yield* call(client, "regent_send", send, "some-other-thread");
      expect(nested.isError).toBe(true);
      expect(nested.text).toContain("is not Thread alpha/cx's session");
      expect(yield* regent.inbox()).toEqual([]);

      const own = yield* call(client, "regent_send", send, processCx.sessionRef);
      expect(own.isError).toBe(false);
      expect(yield* regent.inbox()).toEqual([expect.objectContaining({ body: send.body })]);
    }).pipe(Effect.scoped),
  );

  it.effect("serves no tools to a Codex session regent did not launch", () =>
    Effect.gen(function* () {
      const client = yield* startAdapter(PATH_ENV);
      const { tools } = yield* Effect.promise(() => client.listTools());
      expect(tools).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
