/**
 * Attach scenario (ticket #9): one Project (alpha) of one Harness, pi by default, on a fake
 * Driver, with helpers that play the attached-run wrapper over the socket and run regent's real
 * pi extension in a fake pi. The TUI command lines are the registry entries' own.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures read the wrapper's launch file, as a wrapper does.
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  makeExtension,
  type PiContext,
  type PiEventName,
  type PiExtensionApi,
  type PiTool,
} from "../src/adapters/pi/extension.ts";
import { LaunchFile } from "../src/attach/AttachModule.ts";
import type { LayoutRequest } from "../src/attach/Layout.ts";
import type { HarnessAttach } from "../src/harness/HarnessDefinition.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import type { PayloadOf } from "../src/engine/Operation.ts";
import type { ThreadStop } from "../src/requests/operations.ts";
import type { ThreadDelegate } from "../src/threads/operations.ts";
import { single } from "./delegateFixture.ts";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import { eventually, waitFor } from "./probe.ts";
import { makeWorld, nextCommandId } from "./world.ts";

const MODEL = "openai-codex/gpt-6.2-sol";
const CLAUDE_MODEL = "claude-haiku-5-5";
const CODEX_MODEL = "gpt-6-luna@low";
const decodeLaunchFile = Schema.decodeUnknownSync(Schema.fromJsonString(LaunchFile));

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
    /** The agent calls one of the tools regent's extension registered; resolves to its text. */
    callTool: (name: string, params: Record<string, unknown>) =>
      Effect.promise(() =>
        tools.get(name)!.execute("call", params, undefined, undefined, ctx),
      ).pipe(
        Effect.map((result) => ({
          text: result.content.map((part) => part.text).join("\n"),
          isError: result.isError === true,
        })),
      ),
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

export interface AttachSetupOptions extends FakeDriverOptions {
  /** Where each Claude session's transcript is (`WorldOptions`). */
  readonly transcriptOf?: (sessionRef: string) => string;
  /** Transcript tips from the start (`WorldOptions`). */
  readonly transcriptTips?: Readonly<Record<string, number>>;
  /** Directories from an earlier Daemon, for restart tests. Fresh ones by default. */
  readonly dirs?: { readonly root: string; readonly stateDir: string };
  /**
   * The Project's Harness. Defaults to pi. Claude's Turn ledger comes from hooks. Codex's TUI
   * shares the Headless process (#60).
   */
  readonly harness?: "pi" | "claude" | "codex";
  /** The TUI command line the Harness gives Attach. Defaults to its registry entry's. */
  readonly tui?: HarnessAttach["command"];
  /** Appended to the Project file. */
  readonly projectToml?: string;
  /** A smaller engine stream buffer (`WorldOptions`). */
  readonly streamBuffer?: number;
  /** Extra lines for `config.toml`. */
  readonly config?: string;
}

export const setupAttach = ({ config, ...options }: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const harness = options.harness ?? "pi";
    const model = harness === "claude" ? CLAUDE_MODEL : harness === "codex" ? CODEX_MODEL : MODEL;
    const world = yield* makeWorld({
      ...(options.dirs === undefined ? {} : options.dirs),
      projects: {
        alpha: `rex_session = "alpha-rex"\n[defaults]\nharness = "${harness}"\nmodel = "${model}"\n${options.projectToml ?? ""}`,
      },
      [harness]: {
        ...(harness === "codex" ? { sharesProcess: true } : {}),
        ...options,
      },
      ...(config === undefined ? {} : { config }),
      ...(options.transcriptOf === undefined ? {} : { transcriptOf: options.transcriptOf }),
      ...(options.transcriptTips === undefined ? {} : { transcriptTips: options.transcriptTips }),
      ...(options.streamBuffer === undefined ? {} : { streamBuffer: options.streamBuffer }),
      drivers: (fakes) => ({ [harness]: fakes[harness].driver }),
      ...(options.tui === undefined
        ? {}
        : {
            definitions: (builtIn) =>
              builtIn.map((definition) =>
                definition.name === harness && definition.attach !== undefined
                  ? { ...definition, attach: { ...definition.attach, command: options.tui! } }
                  : definition,
              ),
          }),
    });
    const fake = world[harness];
    const { layout, dispatch, query } = world;
    const alpha = world.dir("alpha");
    const show = world.regent.show;
    const regent = {
      /** A Claude Thread is born Headless unless `born` says otherwise: no hidden TUI here. */
      create: (name?: string, born?: "tui" | "headless", role?: string) =>
        dispatch("thread.create", {
          cwd: alpha,
          ...(name === undefined ? {} : { name }),
          ...(role === undefined ? {} : { role }),
          ...(harness === "claude" ? { born: born ?? "headless" } : {}),
        }),
      send: world.regent.send,
      attach: (threadId: string) => dispatch("thread.attach", {}, threadId),
      /** Ben's own Delegate (#48), under `parentId` when given. */
      delegate: (payload: Omit<PayloadOf<typeof ThreadDelegate>, "cwd">, parentId?: string) =>
        dispatch("thread.delegate", { cwd: alpha, ...payload }, parentId).pipe(Effect.map(single)),
      query,
      peek: world.regent.peek,
      archive: world.regent.archive,
      /** Ben's `regent stop` (#50). */
      stop: (threadId: string, payload: PayloadOf<typeof ThreadStop> = {}) =>
        dispatch("thread.stop", payload, threadId),
      show,
      /** Open Attention items. */
      attention: world.regent.attention(),
      messages: world.regent.messages,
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
      const proof = { attachId: launch.attachId, token: launch.token };
      const commandId = (type: string) => `${type}:${launch.attachId}:${nextCommandId()}`;
      const me = { pid: process.pid, processStart: processStart(process.pid)! };
      return {
        launch,
        ready: (block = "block:test") =>
          world.dispatch(
            "attach.wrapper-ready",
            { ...proof, ...me, block },
            launch.threadId,
            commandId("attach.wrapper-ready"),
          ),
        started: world.dispatchReply(
          "attach.started",
          { ...proof, ...me },
          launch.threadId,
          commandId("attach.started"),
        ),
        /** Reports a TUI pid of its own choosing, such as one that is not running. */
        startedAs: (pid: number, start: string) =>
          world.dispatchReply(
            "attach.started",
            { ...proof, pid, processStart: start },
            launch.threadId,
            commandId("attach.started"),
          ),
        exited: (code = 0) =>
          world.dispatchReply(
            "attach.exited",
            { ...proof, code, signal: null },
            launch.threadId,
            commandId("attach.exited"),
          ),
        /** The env the wrapper gives the TUI, as the pi extension reads it. */
        env: {
          REGENT_THREAD: launch.threadId,
          REGENT_TOKEN: launch.token,
          REGENT_SOCKET: world.socketPath,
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
      setTranscriptTip: world.setTranscriptTip,
      layout,
      regent,
      notifier: world.notifier,
      idleThread,
      processOf: world.processOf,
      linkOf: world.linkOf,
      wrapperFor,
      attachRunning,
      /** Loads regent's extension into a fresh fake pi, as pi does on a session switch. */
      loadExtension: (env: Record<string, string>, sessionFile: string) => {
        const pi = makeFakePi(sessionFile);
        makeExtension(env)(pi.api);
        return pi;
      },
      socketPath: world.socketPath,
      dirs: { root: world.root, stateDir: world.stateDir },
    };
  });
