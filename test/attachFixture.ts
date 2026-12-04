/**
 * Attach scenario (ticket #9): one project (alpha) of one harness, pi by default, on a fake
 * driver, with helpers that play `regent attach --here` over the socket (its real client half,
 * `claimHere`) and run regent's real pi extension in a fake pi. The TUI command lines are the
 * registry entries' own.
 */
import { expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  makeExtension,
  type PiContext,
  type PiEventName,
  type PiExtensionApi,
  type PiTool,
} from "../src/adapters/pi/extension.ts";
import type { LayoutRequest } from "../src/attach/Layout.ts";
import { type Claimed, claimHere, type ClaimOptions } from "../src/attach/wrapper.ts";
import type { HarnessAttach } from "../src/harness/HarnessDefinition.ts";
import type { HookRunner } from "../src/hooks/HookRunner.ts";
import type { PeekEvent } from "../src/headless/operations.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import type { Versions } from "../src/protocol.ts";
import { single } from "./delegateFixture.ts";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import { readOutsideDaemon } from "./realWait.ts";
import type { CodexHome } from "./scriptedCodex.ts";
import { makeWorld, nextCommandId, type SettleScript, type WorldOptions } from "./world.ts";

const MODEL = "openai-codex/gpt-6.2-sol";
const CLAUDE_MODEL = "claude-haiku-5-5";
const CODEX_MODEL = "gpt-6-luna@low";

/**
 * A fake pi API that regent's real extension loads into, as pi loads it, running `model`
 * (`provider/id`).
 */
const makeFakePi = (sessionFile: string, model = "fake/tui-default") => {
  const tools = new Map<string, PiTool>();
  const handlers = new Map<string, Array<(event: unknown, ctx: PiContext) => unknown>>();
  const sent: Array<{
    readonly content: string;
    readonly deliveryId: string;
    readonly deliverAs: string;
    readonly triggerTurn: boolean;
  }> = [];
  let aborts = 0;
  let pending = false;
  /** Tests waiting for the extension to act on a frame the daemon pushed it. */
  const waiters: Array<{ readonly ready: () => boolean; readonly done: Deferred.Deferred<void> }> =
    [];
  const changed = () => {
    for (const waiter of waiters.filter((waiter) => waiter.ready())) {
      waiters.splice(waiters.indexOf(waiter), 1);
      Deferred.doneUnsafe(waiter.done, Effect.void);
    }
  };
  const until = (ready: () => boolean) =>
    Effect.suspend(() => {
      if (ready()) return Effect.void;
      const done = Deferred.makeUnsafe<void>();
      waiters.push({ ready, done });
      return Deferred.await(done);
    });
  const [provider, id] = model.split("/") as [string, string];
  const ctx: PiContext = {
    model: { provider, id },
    sessionManager: { getSessionFile: () => sessionFile },
    ui: { notify: () => {} },
    abort: () => {
      aborts++;
      changed();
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
        triggerTurn: options.triggerTurn,
      });
      changed();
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
    /**
     * Resolves once the extension has passed pi `count` deliveries in all. A push reaches the
     * extension over its own socket, after the daemon's effect that pushed it has finished, so
     * `drain` does not cover it.
     */
    received: (count: number) => until(() => sent.length >= count),
    /** Resolves once the extension has aborted pi's run `count` times, on the daemon's push. */
    aborted: (count: number) => until(() => aborts >= count),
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
    /** The user types a prompt and pi starts a turn on it. */
    humanTypes: Effect.suspend(() =>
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
  /** Directories from an earlier daemon, for restart tests. Fresh ones by default. */
  readonly dirs?: { readonly root: string; readonly stateDir: string };
  /**
   * The project's harness. Defaults to pi. Claude's Turn ledger comes from hooks. Codex's TUI
   * shares the headless process (#60).
   */
  readonly harness?: "pi" | "claude" | "codex";
  /** The TUI command line the harness gives attach. Defaults to its registry entry's. */
  readonly tui?: HarnessAttach["command"];
  /** Appended to the project file. */
  readonly projectToml?: string;
  /** The project names no model, so its Threads run on the harness's own default (#245). */
  readonly noModel?: boolean;
  /** Top-level keys of the project file, such as its `layout`. */
  readonly projectKeys?: string;
  /** A smaller engine stream buffer (`WorldOptions`). */
  readonly streamBuffer?: number;
  /** Extra lines for `config.toml`. */
  readonly config?: string;
  /** Runs hooks for real (`world.ts`). The fake runner by default. */
  readonly hookRunner?: HookRunner;
  /** Plays an older or newer daemon (`WorldOptions`). */
  readonly versions?: Versions;
  /** The settle verdicts from the start (`WorldOptions`). */
  readonly settle?: SettleScript;
  /** Codex's queue and rollouts (`WorldOptions`). */
  readonly codexHome?: CodexHome;
  /** Changes the registry entries (`WorldOptions`), before `tui` applies. */
  readonly definitions?: WorldOptions["definitions"];
  /** Changes composed modules in place (`WorldOptions`). */
  readonly instrument?: WorldOptions["instrument"];
  /** Plays a daemon run from this root (`WorldOptions`). */
  readonly daemonRoot?: string;
}

/**
 * Matches the command the wrapper gets for a harness's TUI: the daemon finds it on its own PATH
 * (#214), so it is this machine's `claude`, `pi`, or `codex` where one is installed, else the
 * bare name.
 */
export const tuiCommand = (name: string) => expect.stringMatching(new RegExp(`^(/.+/)?${name}$`));

export const setupAttach = ({
  config,
  hookRunner,
  versions,
  noModel,
  ...options
}: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const harness = options.harness ?? "pi";
    const model = harness === "claude" ? CLAUDE_MODEL : harness === "codex" ? CODEX_MODEL : MODEL;
    const world = yield* makeWorld({
      ...(options.dirs === undefined ? {} : options.dirs),
      projects: {
        alpha: `rex_session = "alpha-rex"\n${options.projectKeys ?? ""}[defaults]\nharness = "${harness}"\n${noModel === true ? "" : `model = "${model}"\n`}${options.projectToml ?? ""}`,
      },
      [harness]: options,
      ...(config === undefined ? {} : { config }),
      ...(hookRunner === undefined ? {} : { hookRunner }),
      ...(versions === undefined ? {} : { versions }),
      ...(options.transcriptOf === undefined ? {} : { transcriptOf: options.transcriptOf }),
      ...(options.transcriptTips === undefined ? {} : { transcriptTips: options.transcriptTips }),
      ...(options.settle === undefined ? {} : { settle: options.settle }),
      ...(options.codexHome === undefined ? {} : { codexHome: options.codexHome }),
      ...(options.streamBuffer === undefined ? {} : { streamBuffer: options.streamBuffer }),
      ...(options.instrument === undefined ? {} : { instrument: options.instrument }),
      ...(options.daemonRoot === undefined ? {} : { daemonRoot: options.daemonRoot }),
      drivers: (fakes) => ({ [harness]: fakes[harness].driver }),
      definitions: (builtIn) =>
        (options.definitions?.(builtIn) ?? builtIn).map((definition) =>
          options.tui !== undefined &&
          definition.name === harness &&
          definition.attach !== undefined
            ? { ...definition, attach: { ...definition.attach, command: options.tui } }
            : definition,
        ),
    });
    const fake = world[harness];
    const { layout, query } = world;
    const alpha = world.dir("alpha");
    const show = world.regent.show;
    /**
     * Queries, and the daemon commands no verb runs. Verbs run through `verbs` (#249): as the user,
     * `verbs.human`; as a Thread, `verbs.of(process)`.
     */
    const regent = {
      query,
      peek: world.regent.peek,
      archive: world.regent.archive,
      show,
      /** Open attention items. */
      attention: world.regent.attention(),
      messages: world.regent.messages,
    };
    const human = world.verbs.human;

    /** A Thread with a headless process that has run one turn and is idle. */
    const idleThread = Effect.gen(function* () {
      const { thread } = yield* human.create({ where: { project: "alpha" } });
      yield* human.send({ to: { ref: thread.id }, body: "First task." });
      // Not `drain`: a caller may hold effects running, such as a hook or a layout's open.
      const process = yield* fake.started(thread.id);
      yield* process.startTurn;
      yield* process.endTurn("completed", "Did it.");
      yield* process.handled;
      return { thread, process };
    });

    /**
     * Plays `regent attach <thread> --here` in a terminal: `ready` claims the Thread's attach
     * (the one a layout started, or its own) and reports the wrapper ready; the rest report as
     * this attach.
     */
    const here = (threadId: string, options: ClaimOptions = {}) => {
      let claimed: Claimed | undefined;
      const me = { pid: process.pid, processStart: processStart(process.pid)! };
      const proof = () => {
        if (claimed === undefined) throw new Error("The wrapper has not claimed the attach yet.");
        return { attachId: claimed.attachId, token: claimed.token };
      };
      const commandId = (type: string) => `${type}:${claimed!.attachId}:${nextCommandId()}`;
      return {
        /** Claims the attach: the launch, or the result when it is attached elsewhere. */
        claim: claimHere(world.client, threadId, { block: "block:test", ...options }).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              if (outcome._tag === "Claimed") claimed = outcome;
            }),
          ),
        ),
        ready: (block = "block:test") =>
          claimHere(world.client, threadId, { ...options, block }).pipe(
            Effect.flatMap((outcome) =>
              outcome._tag === "Claimed"
                ? Effect.sync(() => {
                    claimed = outcome;
                    return outcome.launch;
                  })
                : Effect.die(new Error(`Attached elsewhere: ${outcome.attach.outcome}`)),
            ),
          ),
        started: Effect.suspend(() =>
          world.dispatchReply(
            "attach.started",
            { ...proof(), ...me },
            threadId,
            commandId("attach.started"),
          ),
        ),
        /** Reports a TUI pid of its own choosing, such as one that is not running. */
        startedAs: (pid: number, start: string) =>
          Effect.suspend(() =>
            world.dispatchReply(
              "attach.started",
              { ...proof(), pid, processStart: start },
              threadId,
              commandId("attach.started"),
            ),
          ),
        exited: (code = 0) =>
          Effect.suspend(() =>
            world.dispatchReply(
              "attach.exited",
              { ...proof(), code, signal: null },
              threadId,
              commandId("attach.exited"),
            ),
          ),
        /** The daemon's next instruction to this wrapper, as `regent attach --here` listens for it. */
        instruction: Effect.suspend(() =>
          world
            .subscribe("attach.instructions", { threadId, ...proof() })
            .pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
        ),
        get attachId() {
          return proof().attachId;
        },
        /** The Thread's launch environment the daemon sent the wrapper (`attach.launch-env`). */
        get threadEnv() {
          if (claimed === undefined) throw new Error("The wrapper has not claimed the attach yet.");
          return claimed.env.env;
        },
        /** The env the wrapper gives the TUI, as the pi extension reads it, once it is ready. */
        get env() {
          return {
            REGENT_THREAD: threadId,
            REGENT_TOKEN: proof().token,
            REGENT_SOCKET: world.socketPath,
          };
        },
      };
    };

    /** Plays the command the layout was asked to run: `regent attach <thread> --here`. */
    const wrapperFor = (request: LayoutRequest) => here(request.thread.id);

    /**
     * Attaches the Thread and plays the layout's wrapper and the TUI's pi extension until the
     * adapter is live. It does not drain: a caller may hold effects running, such as a hook.
     */
    const attachRunning = (threadId: string) =>
      Effect.gen(function* () {
        const before = layout.opens.length;
        yield* human.attach({ thread: { ref: threadId } });
        // The open effect waits for the TUI to start, so `drain` cannot mark the open.
        yield* layout.opened(before + 1);
        const wrapper = wrapperFor(layout.opens.at(-1)!.request);
        const tui = yield* wrapper.ready();
        yield* wrapper.started;
        const session = tui.args[1]!;
        // The TUI runs `--model`'s model, else pi's own default.
        const modelAt = tui.args.indexOf("--model");
        const pi = makeFakePi(session, modelAt === -1 ? undefined : tui.args[modelAt + 1]);
        makeExtension(wrapper.env)(pi.api);
        yield* pi.emit("session_start", { reason: "startup" });
        yield* readOutsideDaemon(
          "the pi extension's adapter registers with the daemon over its own socket",
          regent.show(threadId),
          (detail) => detail.attach?.adapter === true,
        );
        return { wrapper, pi, tui };
      });

    return {
      fake,
      setTranscriptTip: world.setTranscriptTip,
      settleWith: world.settleWith,
      codexHome: world.codexHome,
      layout,
      regent,
      verbs: world.verbs,
      client: world.client,
      notifier: world.notifier,
      idleThread,
      processOf: world.processOf,
      linkOf: world.linkOf,
      wrapperFor,
      here,
      attachRunning,
      /** Loads regent's extension into a fresh fake pi, as pi does on a session switch. */
      loadExtension: (env: Record<string, string>, sessionFile: string) => {
        const pi = makeFakePi(sessionFile);
        makeExtension(env)(pi.api);
        return pi;
      },
      socketPath: world.socketPath,
      hooks: world.hooks,
      dispatch: world.dispatch,
      query: world.query,
      subscribe: world.subscribe,
      drain: world.drain,
      configDir: world.configDir,
      alpha,
      dirs: { root: world.root, stateDir: world.stateDir },
    };
  });

/** A parent with one child, each idle headless, and the agent credentials of each. */
export const setupFamily = (options: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupAttach(options);
    const { fake, verbs, idleThread } = fixture;
    const { thread: parent, process: parentProcess } = yield* idleThread;
    const delegated = single(
      (yield* verbs.human.delegate({
        where: { project: "alpha" },
        task: "Review it.",
        role: "general",
        parent: { ref: parent.id },
      })).delegated,
    );
    const childProcess = yield* fake.started(delegated.thread.id);
    yield* childProcess.startTurn;
    yield* childProcess.endTurn("completed", "Reviewed.");
    yield* childProcess.handled;
    const agentOf = (process: typeof parentProcess) => ({
      threadId: process.spec.threadId,
      token: process.spec.env["REGENT_TOKEN"]!,
      session: process.sessionRef,
    });
    return {
      ...fixture,
      parent,
      child: delegated.thread,
      asParent: agentOf(parentProcess),
      asChild: agentOf(childProcess),
    };
  });

/**
 * Subscribes to the Thread's peek, and once it is live returns what resolves when the peek shows
 * the yield waiting for the turn's next tool boundary: it then holds one effect running, for
 * `drain({ held: 1 })`. The peek reaches the test over the socket, so `drain` does not cover it.
 */
export const awaitingToolBoundary = <E>(peek: Stream.Stream<PeekEvent, E>) =>
  Effect.gen(function* () {
    const live = yield* Deferred.make<void>();
    const fiber = yield* peek.pipe(
      Stream.tap(() => Deferred.succeed(live, undefined)),
      Stream.filter((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* Deferred.await(live);
    return Fiber.join(fiber).pipe(Effect.asVoid);
  });
