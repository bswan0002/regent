/**
 * The live spike for Codex's delivery evidence (#408, spec #406, ADR-0017): the facts the Codex
 * settle step (#416) relies on, proved on the real `codex app-server` over stdio. Opt-in:
 * `vp run test:live` (see `liveFixture.ts`).
 *
 * Each case starts a long turn with regent's `clientUserMessageId`, queues a second prompt behind
 * it with `thread/queue/add`, and SIGKILLs the app-server by its captured pid. Then, on a fresh
 * app-server:
 *
 * - Before `thread/resume`, `thread/queue/list` returns the leftover with its
 *   `clientUserMessageId`; `thread/queue/delete` answers `{deleted: true}`, then `{deleted: false}`
 *   for the same item (a delete that lost a race); and `thread/read` with turns returns `clientId`
 *   on the killed turn's user message, as the rollout's `item_completed` `client_id` does. A
 *   resume after the delete starts nothing.
 * - A resume that comes first starts the leftover by itself, at once: by the time `queue/list`
 *   answers, it is empty. This is where the spec was wrong. The settle step must list, delete and
 *   read before it resumes, or count that self-started turn as read.
 *
 * It drives the app-server itself, as `CodexDriver.ts` does, with no Daemon: the facts are
 * Codex's, not regent's. The last case runs regent's reader (`src/codex/evidence.ts`, #416) on
 * the same leftover.
 *
 * Deviation from #408: it runs on the user's `~/.codex`, as `attachCodex.live.test.ts` does, not a
 * scratch `CODEX_HOME`, which would hold no ChatGPT login; auth.json is not copied. Each case
 * archives the thread it created. The cwd is a temp folder outside git: the app-server asks no
 * one to trust it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives a real app-server and reads its rollout.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { afterAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { codexEvidence } from "../src/codex/evidence.ts";
import { scrubbedEnv } from "../src/env.ts";
import { CLEANUP_TIMEOUT, LIVE, POLL, SCENARIO_TIMEOUT } from "./liveFixture.ts";

type Json = Record<string, any>;

const MODEL = "gpt-6-luna";
const EFFORT = "low";
/** How long a resumed app-server is watched for a turn it starts by itself. */
const IDLE_WATCH_MS = 10_000;

const made: Array<string> = [];
const env = scrubbedEnv(process.env);

/** One `codex app-server` on stdio, in its own process group, and a JSON-RPC client for it. */
const startAppServer = (cwd: string) => {
  const proc = NodeChildProcess.spawn(
    "codex",
    ["app-server", "-c", "check_for_update_on_startup=false"],
    { cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: true },
  );
  const pid = proc.pid!;
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: any) => void }
  >();
  const notifications: Array<{ method: string; params: Json }> = [];
  let buffer = "";
  proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && message.method === undefined) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error === undefined) waiter?.resolve(message.result);
        else waiter?.reject(new Error(JSON.stringify(message.error)));
      } else if (message.id !== undefined) {
        // An approval or other server request: nothing here may run unasked.
        proc.stdin.write(
          `${JSON.stringify({ id: message.id, result: { decision: "decline" } })}\n`,
        );
      } else {
        notifications.push({ method: message.method, params: message.params });
      }
    }
  });
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  const request = (method: string, params: Json): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  return {
    request,
    notifications,
    initialize: async () => {
      await request("initialize", {
        clientInfo: { name: "regent-live", title: "regent-live", version: "0" },
        capabilities: { experimentalApi: true },
      });
      proc.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
    },
    /** SIGKILLs this app-server's process group, by the pid captured at spawn. */
    kill: async () => {
      if (proc.exitCode === null && proc.signalCode === null) process.kill(-pid, "SIGKILL");
      await exited;
    },
  };
};

type AppServer = ReturnType<typeof startAppServer>;

const text = (value: string) => [{ type: "text", text: value, text_elements: [] }];
const newRef = () => `regent:${NodeCrypto.randomUUID()}`;

/**
 * A thread whose app-server was killed mid-turn: `running` is the turn's `clientUserMessageId`,
 * `queued` the prompt it left in Codex's queue.
 */
const leaveQueuedPrompt = async () => {
  const cwd = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-live-codex-evidence-")),
  );
  made.push(cwd);
  const threadParams = { model: MODEL, cwd, approvalPolicy: "never", sandbox: "workspace-write" };
  const first = startAppServer(cwd);
  try {
    await first.initialize();
    const opened = await first.request("thread/start", threadParams);
    const threadId: string = opened.thread.id;
    const [running, queued] = [newRef(), newRef()];
    await first.request("turn/start", {
      threadId,
      input: text("Run the shell command `sleep 45` in the foreground, then reply DONE-A."),
      clientUserMessageId: running,
      effort: EFFORT,
    });
    // The sleep is running, so the next prompt queues behind the turn.
    await expect
      .poll(
        () =>
          first.notifications.some(
            (note) =>
              note.method === "item/started" && note.params.item?.type === "commandExecution",
          ),
        POLL,
      )
      .toBe(true);
    const added = await first.request("thread/queue/add", {
      threadId,
      input: text("Reply with exactly: QUEUED-B"),
      clientUserMessageId: queued,
    });
    expect(added.queuedSubmission).toMatchObject({ clientUserMessageId: queued });
    return { cwd, threadId, threadParams, running, queued, rollout: opened.thread.path as string };
  } finally {
    await first.kill();
  }
};

/** Real time passing with nothing to wait on: the window a self-started turn would show in. */
const watchIdle = (ms: number) =>
  // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- a live test watches a real app-server for a turn it may start by itself; no signal marks its absence.
  NodeTimersPromises.setTimeout(ms);

const turnStarted = (server: AppServer) =>
  server.notifications.some((note) => note.method === "turn/started");

describe.skipIf(!LIVE)("Codex delivery evidence, live (#408)", () => {
  afterAll(() => {
    for (const dir of made) NodeFS.rmSync(dir, { recursive: true, force: true });
  }, CLEANUP_TIMEOUT);

  it(
    "before a resume, the leftover can be listed with its id and deleted, and the thread read",
    async () => {
      const left = await leaveQueuedPrompt();
      const server = startAppServer(left.cwd);
      try {
        await server.initialize();
        const { threadId } = left;

        const listed = await server.request("thread/queue/list", { threadId });
        expect(listed.data).toMatchObject([{ clientUserMessageId: left.queued }]);

        const read = await server.request("thread/read", { threadId, includeTurns: true });
        expect(
          read.thread.turns.map((turn: Json) => ({
            status: turn.status,
            clientIds: turn.items
              .filter((item: Json) => item.type === "userMessage")
              .map((item: Json) => item.clientId),
          })),
        ).toEqual([{ status: "interrupted", clientIds: [left.running] }]);
        // The rollout carries the same id, for a reader with no app-server.
        const completed = NodeFS.readFileSync(left.rollout, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((row) => row.type === "event_msg" && row.payload?.type === "item_completed")
          .map((row) => row.payload.item.client_id)
          .filter((id) => id !== undefined && id !== null);
        expect(completed).toEqual([left.running]);

        const item = listed.data[0].id;
        const deleted = await server.request("thread/queue/delete", {
          threadId,
          queuedSubmissionId: item,
        });
        expect(deleted).toEqual({ deleted: true });
        // A second delete of the same item: the case where a settle lost the race.
        expect(
          await server.request("thread/queue/delete", { threadId, queuedSubmissionId: item }),
        ).toEqual({ deleted: false });
        expect((await server.request("thread/queue/list", { threadId })).data).toEqual([]);

        await server.request("thread/resume", {
          threadId,
          ...left.threadParams,
          excludeTurns: true,
        });
        await watchIdle(IDLE_WATCH_MS);
        expect(turnStarted(server)).toBe(false);
        await server.request("thread/archive", { threadId });
      } finally {
        await server.kill();
      }
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "a resumed app-server starts a leftover queued prompt by itself",
    async () => {
      const left = await leaveQueuedPrompt();
      const server = startAppServer(left.cwd);
      try {
        await server.initialize();
        const { threadId } = left;
        await server.request("thread/resume", {
          threadId,
          ...left.threadParams,
          excludeTurns: true,
        });
        // Already gone from the queue when the next request is answered.
        expect((await server.request("thread/queue/list", { threadId })).data).toEqual([]);
        await expect
          .poll(() => server.notifications.some((note) => note.method === "turn/completed"), POLL)
          .toBe(true);

        const read = await server.request("thread/read", { threadId, includeTurns: true });
        expect(
          read.thread.turns.map((turn: Json) =>
            turn.items
              .filter((item: Json) => item.type === "userMessage")
              .map((item: Json) => item.clientId),
          ),
        ).toEqual([[left.running], [left.queued]]);
        await server.request("thread/archive", { threadId });
      } finally {
        await server.kill();
      }
    },
    SCENARIO_TIMEOUT,
  );

  // Live, on the real clock: the transport's dial retry and the reader's timeout wait in real time.
  it.live(
    "regent's reader settles the leftover unread and the killed turn's prompt read (#416)",
    () =>
      Effect.gen(function* () {
        const left = yield* Effect.promise(leaveQueuedPrompt);
        const { threadId } = left;
        const deliveryOf = (ref: string) => ref.slice("regent:".length);
        const [running, queued] = [deliveryOf(left.running), deliveryOf(left.queued)];
        const verdicts = yield* codexEvidence({ command: "codex" })({
          cwd: left.cwd,
          sessionRef: threadId,
          env,
          launchArgs: [],
          mode: "headless",
          deliveries: [running, queued].map((deliveryId) => ({ deliveryId, text: "", sentAt: 0 })),
        });
        expect(verdicts).toEqual({ [running]: "read", [queued]: "unread" });

        // The reader's app-server is gone, and Codex's queue holds nothing a resume would run.
        yield* Effect.promise(async () => {
          const server = startAppServer(left.cwd);
          try {
            await server.initialize();
            expect((await server.request("thread/queue/list", { threadId })).data).toEqual([]);
            await server.request("thread/resume", {
              threadId,
              ...left.threadParams,
              excludeTurns: true,
            });
            await watchIdle(IDLE_WATCH_MS);
            expect(turnStarted(server)).toBe(false);
            await server.request("thread/archive", { threadId });
          } finally {
            await server.kill();
          }
        });
      }),
    SCENARIO_TIMEOUT,
  );
});
