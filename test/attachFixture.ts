/**
 * A Daemon for Attach tests (ticket #9): pi Threads on a fake Driver, a fake Layout that records
 * what it was asked to open and focus, and helpers that play the attached-run wrapper over the
 * socket and run regent's real pi extension in a fake pi.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config files and read the wrapper's launch file, as a wrapper does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AdapterHub from "../src/adapters/AdapterHub.ts";
import { makeAdapterModule } from "../src/adapters/AdapterModule.ts";
import {
  makeExtension,
  type PiContext,
  type PiEventName,
  type PiExtensionApi,
  type PiTool,
} from "../src/adapters/pi/extension.ts";
import { LaunchFile, makeAttachModule, type WrapperLaunch } from "../src/attach/AttachModule.ts";
import type { LayoutExecutor, LayoutRequest, SplitRequest } from "../src/attach/Layout.ts";
import { makeAttentionModule } from "../src/attention/AttentionModule.ts";
import { makeClaudeDriver } from "../src/claude/ClaudeDriver.ts";
import { makeCodexDriver } from "../src/codex/CodexDriver.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import type { HeadlessDriver } from "../src/headless/Driver.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import { makeRequestsModule } from "../src/requests/RequestsModule.ts";
import { makeWorkspacesModule } from "../src/workspaces/WorkspacesModule.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { type FakeDriverOptions, makeFakeDriver } from "./fakeDriver.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { makeFakeNotifier } from "./fakeNotifier.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { eventually, waitFor } from "./probe.ts";

const MODEL = "openai-codex/gpt-6.2-sol";
const CLAUDE_MODEL = "claude-haiku-5-5";
const CODEX_MODEL = "gpt-6-luna@low";
const decodeLaunchFile = Schema.decodeUnknownSync(Schema.fromJsonString(LaunchFile));

export interface FakeLayout {
  readonly layout: LayoutExecutor;
  readonly opens: Array<{ readonly request: LayoutRequest; readonly script: string | undefined }>;
  readonly focuses: Array<string>;
  readonly splits: Array<SplitRequest>;
  /** Runs at each open, before it returns, to look at the world as the Layout sees it. */
  onOpen: (() => void) | undefined;
}

/** A Layout executor that records its calls: the fake Rex executor. */
export const makeFakeLayout = (): FakeLayout => {
  const fake: FakeLayout = {
    opens: [],
    focuses: [],
    splits: [],
    onOpen: undefined,
    layout: {
      open: (request, script) =>
        Effect.sync(() => {
          fake.onOpen?.();
          fake.opens.push({ request, script });
        }),
      focus: (block) =>
        Effect.sync(() => {
          fake.focuses.push(block);
        }),
      split: (request) =>
        Effect.sync(() => {
          fake.splits.push(request);
        }),
    },
  };
  return fake;
};

/** A fake pi API that regent's real extension loads into, as pi loads it. */
const makeFakePi = (sessionFile: string) => {
  const tools = new Map<string, PiTool>();
  const handlers = new Map<string, Array<(event: unknown, ctx: PiContext) => unknown>>();
  const sent: Array<{
    readonly content: string;
    readonly deliveryId: string;
    readonly deliverAs: string;
  }> = [];
  let aborts = 0;
  let pending = false;
  const ctx: PiContext = {
    sessionManager: { getSessionFile: () => sessionFile },
    ui: { notify: () => {} },
    abort: () => {
      aborts++;
    },
    hasPendingMessages: () => pending,
  };
  const api: PiExtensionApi = {
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool) => {
      if (!tools.has(tool.name)) tools.set(tool.name, tool);
    },
    sendMessage: (message, options) => {
      sent.push({
        content: message.content,
        deliveryId: String(message.details["deliveryId"]),
        deliverAs: options.deliverAs,
      });
    },
  };
  /** Fires a pi event and waits for the extension's handlers, its reports included. */
  const emit = (event: PiEventName, payload: unknown = {}) =>
    Effect.promise(() =>
      Promise.all((handlers.get(event) ?? []).map((handler) => handler(payload, ctx))),
    ).pipe(Effect.asVoid);
  return {
    api,
    sent,
    emit,
    get aborts() {
      return aborts;
    },
    setPending: (value: boolean) => {
      pending = value;
    },
    /** Ben types a prompt and pi starts a turn on it. */
    benTypes: Effect.suspend(() =>
      Effect.all([
        emit("input", { source: "interactive", text: "hello" }),
        emit("before_agent_start", { messageType: "user" }),
        emit("agent_start"),
      ]),
    ).pipe(Effect.asVoid),
    /** pi starts a turn on a delivery it was pushed, and reads it. */
    runsDelivery: (deliveryId: string) =>
      Effect.all([
        emit("before_agent_start", {
          messageType: "custom",
          message: { customType: "regent", details: { deliveryId } },
        }),
        emit("agent_start"),
        emit("message_start", {
          message: { role: "custom", customType: "regent", details: { deliveryId } },
        }),
      ]).pipe(Effect.asVoid),
    /** pi reads a delivery into its running turn. */
    reads: (deliveryId: string) =>
      emit("message_start", {
        message: { role: "custom", customType: "regent", details: { deliveryId } },
      }),
    settles: (aborted = false) =>
      Effect.all([
        emit("message_end", {
          message: {
            role: "assistant",
            content: "Done.",
            stopReason: aborted ? "aborted" : "stop",
          },
        }),
        emit("agent_settled", { aborted }),
      ]).pipe(Effect.asVoid),
  };
};

let counter = 0;
const nextId = () => `attach-cmd-${++counter}`;

export interface AttachSetupOptions extends FakeDriverOptions {
  /** Directories from an earlier Daemon, for restart tests. Fresh ones by default. */
  readonly dirs?: { readonly root: string; readonly stateDir: string };
  /**
   * The Project's Harness. Defaults to pi. Claude's Turn ledger comes from hooks. Codex's TUI
   * shares the Headless process (#60), with the real Codex Driver's command line.
   */
  readonly harness?: "pi" | "claude" | "codex";
  /**
   * The TUI command line the Driver gives Attach. Defaults to a `pi` the tests never run, or
   * the real Claude Driver's.
   */
  readonly tui?: HeadlessDriver["attachCommand"];
  /** Appended to the Project file. */
  readonly projectToml?: string;
}

export const setupAttach = (options: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const root = options.dirs?.root ?? (yield* tempStateDir);
    const stateDir = options.dirs?.stateDir ?? (yield* tempStateDir);
    const configDir = NodePath.join(root, "config");
    const alpha = NodePath.join(root, "alpha");
    NodeFS.mkdirSync(alpha, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
    const harness = options.harness ?? "pi";
    const model = harness === "claude" ? CLAUDE_MODEL : harness === "codex" ? CODEX_MODEL : MODEL;
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", "alpha.toml"),
      `root = "${alpha}"\nrex_session = "alpha-rex"\n[defaults]\nharness = "${harness}"\nmodel = "${model}"\n${options.projectToml ?? ""}`,
    );
    const fake = makeFakeDriver({
      ...(harness === "claude" ? { turnLedger: "hooks" as const } : {}),
      ...(harness === "codex" ? { sharesProcess: true } : {}),
      ...options,
    });
    const claude = makeClaudeDriver({ claudePath: "claude" });
    const codex = makeCodexDriver({ command: "codex" });
    const driver: HeadlessDriver = {
      ...fake.driver,
      ...(harness === "claude" ? { attachCreatesSession: claude.attachCreatesSession! } : {}),
      attachCommand:
        options.tui ??
        (harness === "claude"
          ? claude.attachCommand!
          : harness === "codex"
            ? codex.attachCommand!
            : (spec) => ({
                command: "pi",
                args: ["--session", spec.sessionRef, "--model", spec.model, ...spec.launchArgs],
              })),
    };
    const layout = makeFakeLayout();
    const notifier = makeFakeNotifier();
    const adapters = AdapterHub.make();
    const daemon = yield* bootDaemon({
      stateDir,
      modules: [
        makeThreadsModule({ configDir }),
        makeHeadlessModule({
          configDir,
          harnesses: makeHarnessRegistry({ drivers: { [harness]: driver } }),
          hiddenTui: unusedHiddenTui,
          adapters,
        }),
        makeAttentionModule({ configDir, notify: notifier.notify }),
        makeAdapterModule,
        makeAttachModule({
          configDir,
          harnesses: makeHarnessRegistry({ drivers: { [harness]: driver } }),
          layout: layout.layout,
          adapters,
        }),
        makeRequestsModule({
          configDir,
          harnesses: makeHarnessRegistry({ drivers: { [harness]: driver } }),
        }),
        makeWorkspacesModule({ configDir }),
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
      /** A Claude Thread is born Headless unless `born` says otherwise: no hidden TUI here. */
      create: (name?: string, born?: "tui" | "headless", role?: string) =>
        dispatch("thread.create", {
          cwd: alpha,
          ...(name === undefined ? {} : { name }),
          ...(role === undefined ? {} : { role }),
          ...(harness === "claude" ? { born: born ?? "headless" } : {}),
        }).pipe(Effect.map((view) => view as { id: string })),
      send: (threadId: string, body: string, mode?: string) =>
        dispatch(
          "message.send",
          { body, ...(mode === undefined ? {} : { deliveryMode: mode }) },
          threadId,
        ).pipe(Effect.map((sent) => sent as any)),
      attach: (threadId: string) => dispatch("thread.attach", {}, threadId),
      /** Ben's own Delegate (#48), under `parentId` when given. */
      delegate: (payload: Record<string, unknown>, parentId?: string) =>
        dispatch("thread.delegate", { cwd: alpha, ...payload }, parentId).pipe(
          Effect.map((result) => result as any),
        ),
      query: (name: string, input: unknown) =>
        client.call({ type: "query", name, input }).pipe(Effect.map((reply) => reply as any)),
      peek: (threadId: string) => client.subscribe("thread.peek", { threadId }),
      archive: (threadId: string) => dispatch("thread.archive", {}, threadId),
      /** Ben's `regent stop` (#50). */
      stop: (threadId: string, payload: Record<string, unknown> = {}) =>
        dispatch("thread.stop", payload, threadId),
      show,
      /** Open Attention items. */
      attention: client
        .call({ type: "query", name: "attention.list", input: { all: false } })
        .pipe(Effect.map((list) => (list as { items: Array<any> }).items)),
      /** Each recent Message as [body, outcome, status], oldest first. */
      messages: (threadId: string) =>
        show(threadId).pipe(
          Effect.map((detail) =>
            [...detail.recentMessages]
              .reverse()
              .map((message: any) => [message.body, message.outcome, message.status]),
          ),
        ),
    };

    /** A Thread with a Headless process that has run one turn and is idle. */
    const idleThread = Effect.gen(function* () {
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "First task.");
      yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === thread.id));
      const process = fake.latest;
      yield* process.startTurn;
      yield* process.endTurn("completed", "Did it.");
      yield* process.handled;
      return { thread, process };
    });

    /** Plays the wrapper the Layout was asked to run: its launch file, then its reports. */
    const wrapperFor = (request: LayoutRequest) => {
      const launch = decodeLaunchFile(NodeFS.readFileSync(request.argv[2]!, "utf8"));
      const report = (type: string, payload: object) =>
        client.dispatch({
          commandId: `${type}:${launch.attachId}:${nextId()}`,
          type,
          threadId: launch.threadId,
          payload: { attachId: launch.attachId, token: launch.token, ...payload },
        });
      const me = { pid: process.pid, processStart: processStart(process.pid)! };
      return {
        launch,
        ready: (block = "block:test") =>
          report("attach.wrapper-ready", { ...me, block }).pipe(
            Effect.map((reply: any) =>
              "error" in reply ? reply : (reply.result as WrapperLaunch),
            ),
          ),
        started: report("attach.started", me),
        /** Reports a TUI pid of its own choosing, such as one that is not running. */
        startedAs: (pid: number, start: string) =>
          report("attach.started", { pid, processStart: start }),
        exited: (code = 0) => report("attach.exited", { code, signal: null }),
        /** The env the wrapper gives the TUI, as the pi extension reads it. */
        env: {
          REGENT_THREAD: launch.threadId,
          REGENT_TOKEN: launch.token,
          REGENT_SOCKET: daemon.socketPath,
        },
      };
    };

    /**
     * Attaches the Thread and plays the Layout's wrapper and the TUI's pi extension until the
     * Adapter is live.
     */
    const attachRunning = (threadId: string) =>
      Effect.gen(function* () {
        const before = layout.opens.length;
        yield* regent.attach(threadId);
        yield* waitFor(() => layout.opens.length > before);
        const wrapper = wrapperFor(layout.opens.at(-1)!.request);
        const tui = yield* wrapper.ready();
        yield* wrapper.started;
        const session = tui.args[1]!;
        const pi = makeFakePi(session);
        makeExtension(wrapper.env)(pi.api);
        yield* pi.emit("session_start", { reason: "startup" });
        yield* eventually(regent.show(threadId), (detail) => detail.attach?.adapter === true);
        return { wrapper, pi, tui };
      });

    return {
      fake,
      layout,
      regent,
      notifier,
      idleThread,
      wrapperFor,
      attachRunning,
      /** Loads regent's extension into a fresh fake pi, as pi does on a session switch. */
      loadExtension: (env: Record<string, string>, sessionFile: string) => {
        const pi = makeFakePi(sessionFile);
        makeExtension(env)(pi.api);
        return pi;
      },
      socketPath: daemon.socketPath,
      dirs: { root, stateDir },
    };
  });
