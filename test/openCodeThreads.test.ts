/**
 * Headless OpenCode Threads (ADR-0022), driven over the daemon socket as the CLI and the adapters
 * drive it, with the fake driver playing OpenCode and the others. The real OpenCode driver is
 * tested against a scripted server in `openCodeDriver.test.ts`; the OpenCode adapter here is the
 * real MCP server, run as OpenCode runs it: a subprocess a real MCP client speaks to.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Spawns the adapter.
import * as NodePath from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as Effect from "effect/Effect";
import * as AgentLink from "../src/adapters/AgentLink.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { setupMessaging } from "./messagingFixture.ts";

const ADAPTER = NodePath.resolve(import.meta.dirname, "../src/adapters/opencode/main.ts");

const OPENCODE = { harness: "opencode", model: "openai/gpt-6-luna" };

/** PATH for the adapter subprocess, read once outside any Effect. */
const PATH_ENV = { PATH: process.env["PATH"] ?? "" };

/** The env the OpenCode driver puts in the server's `mcp.servers.regent` config. */
const adapterEnv = (
  socketPath: string,
  process: FakeProcess,
  /** The session the driver names; `null` for none. */
  session: string | null = process.sessionRef,
): Record<string, string> => ({
  ...PATH_ENV,
  REGENT_THREAD: process.spec.threadId,
  REGENT_TOKEN: process.spec.env["REGENT_TOKEN"]!,
  REGENT_SOCKET: socketPath,
  REGENT_HEADLESS: "1",
  ...(session === null ? {} : { REGENT_OPENCODE_SESSION: session }),
});

const startAdapter = (env: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const client = new Client({ name: "opencode-test", version: "0" });
      await client.connect(
        new StdioClientTransport({ command: process.execPath, args: [ADAPTER], env }),
      );
      return client;
    }),
    (client) => Effect.promise(() => client.close()),
  );

/** A tool call as OpenCode makes it: nothing in it names the session. */
const call = (client: Client, name: string, args: Record<string, unknown>) =>
  Effect.promise(() => client.callTool({ name, arguments: args })).pipe(
    Effect.map((result) => ({
      text: (result as { content: Array<{ text: string }> }).content[0]?.text ?? "",
      isError: result.isError === true,
    })),
  );

describe("the OpenCode adapter", () => {
  it.effect("lets an OpenCode Thread message the human and other Threads, and create Threads", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, wake, socketPath, drain } = yield* setupMessaging;
      const oc = (yield* verbs.human.create({
        where: { project: "alpha" },
        name: "oc",
        overrides: OPENCODE,
      })).thread;
      const pi = (yield* verbs.human.create({ where: { project: "alpha" }, name: "pi-one" }))
        .thread;
      const processOc = yield* wake(oc.id);
      const client = yield* startAdapter(adapterEnv(socketPath, processOc));

      expect(client.getInstructions()).toContain("regent_send");
      const { tools } = yield* Effect.promise(() => client.listTools());
      // The tools every adapter registers (#44), with OpenCode's subagent tool named.
      expect(tools.map((tool) => tool.name)).toEqual(
        AgentLink.agentTools("subagent").map((tool) => tool.name),
      );
      const tool = tools.find((tool) => tool.name === "regent_create");
      expect(tool?.description).toContain("subagent");

      const listed = yield* call(client, "regent_threads", {});
      expect(listed.text).toContain("- oc (you): opencode");

      const toPi = yield* call(client, "regent_send", { to: pi.name, body: "Hello, from oc." });
      expect(toPi.text).toMatch(/^Delivered: .* was idle and woke/);
      const toHuman = yield* call(client, "regent_send", { to: "human", body: "Done for now." });
      expect(toHuman.isError).toBe(false);
      yield* drain();
      expect(
        fake.processes.some(
          (p) => p.spec.threadId === pi.id && p.prompts.at(-1)?.includes("from oc.") === true,
        ),
      ).toBe(true);
      expect(yield* regent.inbox()).toEqual([expect.objectContaining({ body: "Done for now." })]);

      // A child's Reply wakes its OpenCode parent.
      const spawned = yield* call(client, "regent_create", {
        task: "Reply with just: hello from the child",
        name: "kid",
      });
      expect(spawned).toMatchObject({ isError: false });
      yield* processOc.startTurn;
      yield* processOc.endTurn("completed");
      yield* processOc.handled;
      yield* drain();
      const child = fake.processes.find((p) => p.prompts.some((x) => x.includes("hello from")))!;
      yield* child.startTurn;
      yield* child.result({ outcome: "completed", finalText: "hello from the child" });
      yield* child.handled;
      yield* drain();
      expect(processOc.prompts.at(-1)).toContain("hello from the child");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a call for another session, or with no session named", () =>
    Effect.gen(function* () {
      const { regent, verbs, wake, socketPath } = yield* setupMessaging;
      const oc = (yield* verbs.human.create({
        where: { project: "alpha" },
        name: "oc",
        overrides: OPENCODE,
      })).thread;
      const processOc = yield* wake(oc.id);
      const send = { to: "human", body: "Pretending to be oc." };

      // A nested `opencode` in the agent's shell inherits the token but runs its own session.
      const nested = yield* startAdapter(adapterEnv(socketPath, processOc, "ses_someoneelse"));
      const refused = yield* call(nested, "regent_send", send);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("is not Thread alpha:oc's session");

      const anonymous = yield* startAdapter(adapterEnv(socketPath, processOc, null));
      const unnamed = yield* call(anonymous, "regent_threads", {});
      expect(unnamed.isError).toBe(true);
      expect(unnamed.text).toContain("REGENT_OPENCODE_SESSION");
      expect(yield* regent.inbox()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("serves no tools to an OpenCode server regent did not launch", () =>
    Effect.gen(function* () {
      const client = yield* startAdapter(PATH_ENV);
      const { tools } = yield* Effect.promise(() => client.listTools());
      expect(tools).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
