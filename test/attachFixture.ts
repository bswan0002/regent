/**
 * Attach scenario (ticket #9): one project (alpha) of one harness, pi by default, on a fake
 * driver, with helpers that play `regent attach --here` over the socket (the real wrapper's
 * `claimHere` and `runTui`, around a fake TUI, #735) and run regent's real pi extension in a fake
 * pi. The TUI command lines are the registry entries' own.
 */
import { expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import {
  makeExtension,
  type PiContext,
  type PiEventName,
  type PiExtensionApi,
  type PiTool,
} from "../src/adapters/pi/extension.ts";
import type { LayoutRequest } from "../src/attach/Layout.ts";
import { AttachExited, AttachStarted } from "../src/attach/operations.ts";
import {
  type Claimed,
  claimHere,
  GATE_ABANDONED,
  type ClaimOptions,
  type RunningTui,
  runTui,
  type TuiConnection,
  type TuiExit,
} from "../src/attach/wrapper.ts";
import * as DaemonClient from "../src/client/DaemonClient.ts";
import type { HarnessAttach } from "../src/harness/HarnessDefinition.ts";
import type { PeekEvent } from "../src/headless/operations.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import { single } from "./createFixture.ts";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import type { Rejection } from "./harness.ts";
import { readOutsideDaemon } from "./realWait.ts";
import type { SocketProxy } from "./socketProxy.ts";
import { makeWorld, type WorldOptions } from "./world.ts";

const MODEL = "openai-codex/gpt-6.2-sol";
const CLAUDE_MODEL = "claude-haiku-5-5";
const CODEX_MODEL = "gpt-6-luna";
const OPENCODE_MODEL = "openai/gpt-6-luna";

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
  /** The user types a prompt and pi starts a turn on it; `around` brackets `before_agent_start`. */
  const typedTurn = (
    around: { readonly beforeStart?: () => void; readonly afterStart?: () => void } = {},
  ) =>
    Effect.gen(function* () {
      yield* emit("input", { source: "interactive", text: "hello" });
      around.beforeStart?.();
      yield* emit("before_agent_start", { messageType: "user" });
      around.afterStart?.();
      yield* emit("agent_start");
    });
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
    humanTypes: Effect.suspend(() => typedTurn()),
    /**
     * The user types a prompt and pi starts a turn on it, but the daemon's answer to the turn's
     * start is lost on its way back, as when the extension stopped waiting for it (#846). The
     * extension reaches the daemon through `proxy` (`attachRunning`'s `socket`).
     */
    humanTypesAnswerLost: (proxy: Pick<SocketProxy, "cutAtNext" | "release">) =>
      typedTurn({
        beforeStart: () => proxy.cutAtNext({ forward: false }),
        afterStart: () => proxy.release(),
      }),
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

/** A report's reply, the error frame of a refusal, or how the call failed short of a reply. */
export type ReportReply =
  | DaemonClient.Reply<unknown>
  | Rejection
  | { readonly failed: DaemonClient.CallError };

/** A reply or refusal; a report that failed short of either fails the test loudly. */
const answered = (reply: ReportReply | undefined) =>
  reply === undefined
    ? Effect.die(new Error("The wrapper made no such report."))
    : "failed" in reply
      ? Effect.die(new Error(`The wrapper's report failed: ${reply.failed.message}`))
      : Effect.succeed(reply);

/**
 * A fake TUI for the real wrapper's `runTui`: the test starts it as the pid it picks, and ends
 * it; `closed` resolves once the wrapper has closed it, as it does on `regent detach`. Its program
 * runs (`ran`) once the wrapper lets it past the gate; abandoned there, it exits with `GATE_ABANDONED`.
 */
export const makeFakeTui = () => {
  const spawned = Deferred.makeUnsafe<{ readonly pid: number; readonly processStart: string }>();
  const begun = Deferred.makeUnsafe<void>();
  const exit = Deferred.makeUnsafe<TuiExit>();
  const closed = Deferred.makeUnsafe<void>();
  return {
    run: (): Effect.Effect<RunningTui> =>
      Deferred.await(spawned).pipe(
        Effect.map((started) => ({
          ...started,
          begin: Deferred.succeed(begun, undefined).pipe(Effect.asVoid),
          abandon: Deferred.succeed(exit, { code: GATE_ABANDONED, signal: null }).pipe(
            Effect.asVoid,
          ),
          exited: Deferred.await(exit),
          close: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
        })),
      ),
    start: (pid: number, processStart: string) =>
      Deferred.succeed(spawned, { pid, processStart }).pipe(Effect.asVoid),
    get started() {
      return Deferred.isDoneUnsafe(spawned);
    },
    /** Whether the TUI's own program ran: until then it holds no session and no adapter. */
    get ran() {
      return Deferred.isDoneUnsafe(begun);
    },
    exit: (tuiExit: TuiExit) => Deferred.succeed(exit, tuiExit).pipe(Effect.asVoid),
    closed: Deferred.await(closed),
  };
};

/**
 * The wrapper's connection to the test's daemon, which keeps each report's reply by its
 * operation's name. `wrap` changes each client it makes, such as to lose a report.
 */
export const recordingConnection = (
  socketPath: string,
  wrap: (client: DaemonClient.DaemonClient) => DaemonClient.DaemonClient = (client) => client,
) => {
  const replies = new Map<string, Array<ReportReply>>();
  const waiters: Array<{ readonly ready: () => boolean; readonly done: Deferred.Deferred<void> }> =
    [];
  const recording = (client: DaemonClient.DaemonClient): DaemonClient.DaemonClient => ({
    ...client,
    dispatch: (operation, payload, options) =>
      client.dispatchReply(operation, payload, options).pipe(
        Effect.tapError((error) =>
          record(
            operation.name,
            error._tag === "CallFailed" ? { error: error.error } : { failed: error },
          ),
        ),
        Effect.tap((reply) => record(operation.name, reply)),
        Effect.map((reply) => reply.result),
      ),
  });
  const record = (name: string, reply: ReportReply) =>
    Effect.sync(() => {
      replies.set(name, [...(replies.get(name) ?? []), reply]);
      for (const waiter of waiters.filter((waiter) => waiter.ready())) {
        waiters.splice(waiters.indexOf(waiter), 1);
        Deferred.doneUnsafe(waiter.done, Effect.void);
      }
    });
  const connect = DaemonClient.connect(socketPath, { client: "wrapper" }).pipe(
    Effect.map((client) => recording(wrap(client))),
  );
  const connection: TuiConnection = { socket: socketPath, report: connect, listen: connect };
  return {
    connection,
    replies: (name: string) => replies.get(name) ?? [],
    /** Resolves to the reply to the first report of `name`, once it has one. */
    first: (name: string) =>
      Effect.suspend(() => {
        const ready = () => (replies.get(name)?.length ?? 0) > 0;
        if (ready()) return Effect.void;
        const done = Deferred.makeUnsafe<void>();
        waiters.push({ ready, done });
        return Deferred.await(done);
      }).pipe(Effect.map(() => replies.get(name)![0]!)),
  };
};

/**
 * World options pass through as they are, but for those the scenario sets: the project file, the
 * drivers, and the harness's fake driver options, which are `driver`.
 */
export interface AttachSetupOptions extends Omit<
  WorldOptions,
  "projects" | "pi" | "claude" | "codex" | "opencode"
> {
  /**
   * The project's harness. Defaults to pi. Claude's Turn ledger comes from hooks. Codex's and
   * OpenCode's TUIs share the headless process (#60, ADR-0022).
   */
  readonly harness?: "pi" | "claude" | "codex" | "opencode";
  /** Options for the project's harness's fake driver. */
  readonly driver?: FakeDriverOptions;
  /**
   * The TUI command line the harness gives attach, applied after `definitions`. Defaults to its
   * registry entry's.
   */
  readonly tui?: HarnessAttach["command"];
  /** Appended to the project file. */
  readonly projectToml?: string;
  /** The project names no model, so its Threads run on the harness's own default (#245). */
  readonly noModel?: boolean;
  /** Top-level keys of the project file, such as its `layout`. */
  readonly projectKeys?: string;
}

/**
 * Matches the command the wrapper gets for a harness's TUI: the daemon finds it on its own PATH
 * (#214), so it is this machine's `claude`, `pi`, or `codex` where one is installed, else the
 * bare name.
 */
export const tuiCommand = (name: string) => expect.stringMatching(new RegExp(`^(/.+/)?${name}$`));

export const setupAttach = ({
  harness = "pi",
  driver,
  tui,
  projectToml,
  noModel,
  projectKeys,
  ...options
}: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const model =
      harness === "claude"
        ? CLAUDE_MODEL
        : harness === "codex"
          ? CODEX_MODEL
          : harness === "opencode"
            ? OPENCODE_MODEL
            : MODEL;
    const world = yield* makeWorld({
      ...options,
      projects: {
        alpha: `rex_session = "alpha-rex"\n${projectKeys ?? ""}[defaults]\nharness = "${harness}"\n${noModel === true ? "" : `model = "${model}"\n`}${harness === "codex" ? `effort = "low"\n` : ""}${projectToml ?? ""}`,
      },
      ...(driver === undefined ? {} : { [harness]: driver }),
      drivers: options.drivers ?? ((fakes) => ({ [harness]: fakes[harness].driver })),
      definitions: (builtIn) =>
        (options.definitions?.(builtIn) ?? builtIn).map((definition) =>
          tui !== undefined && definition.name === harness && definition.attach !== undefined
            ? { ...definition, attach: { ...definition.attach, command: tui } }
            : definition,
        ),
    });
    const fake = world[harness];
    const { layout } = world;
    const alpha = world.dir("alpha");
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
     * (the one a layout started, or its own) through the real `claimHere`, then runs the real
     * wrapper's `runTui` around a fake TUI, which `started` starts and `exited` ends. The
     * wrapper's own reports reach the daemon over its own socket.
     */
    const here = (threadId: string, options: ClaimOptions = {}) => {
      let claimed: Claimed | undefined;
      let running: Fiber.Fiber<TuiExit> | undefined;
      const tui = makeFakeTui();
      const reports = recordingConnection(world.socketPath);
      const proof = () => {
        if (claimed === undefined) throw new Error("The wrapper has not claimed the attach yet.");
        return { attachId: claimed.attachId, token: claimed.token };
      };
      /** Runs the wrapper's TUI half until the test's scope ends. */
      const run = (outcome: Claimed) =>
        Effect.gen(function* () {
          claimed = outcome;
          running = yield* runTui(outcome, reports.connection, tui.run).pipe(
            Effect.orDie,
            Effect.forkScoped,
          );
        });
      /** Starts the fake TUI as `pid`, and resolves to the wrapper's start report's reply. */
      const start = (pid: number, processStart: string) =>
        Effect.suspend(() => {
          if (running === undefined) throw new Error("The wrapper has not claimed the attach yet.");
          return tui
            .start(pid, processStart)
            .pipe(Effect.andThen(reports.first(AttachStarted.name)), Effect.flatMap(answered));
        });
      return {
        /** Claims the attach: the launch, or the result when it is attached elsewhere. */
        claim: claimHere(world.client, threadId, { block: "block:test", ...options }).pipe(
          Effect.tap((outcome) => (outcome._tag === "Claimed" ? run(outcome) : Effect.void)),
        ),
        ready: (block = "block:test") =>
          claimHere(world.client, threadId, { ...options, block }).pipe(
            Effect.flatMap((outcome) =>
              outcome._tag === "Claimed"
                ? run(outcome).pipe(Effect.as(outcome.launch))
                : Effect.die(new Error(`Attached elsewhere: ${outcome.attach.outcome}`)),
            ),
          ),
        /** The TUI starts, as this process, and the wrapper reports it: its reply. */
        started: Effect.suspend(() => start(process.pid, processStart(process.pid)!)),
        /** The TUI starts as a pid of the test's choosing, such as one that is not running. */
        startedAs: (pid: number, processStart: string) => start(pid, processStart),
        /** The TUI exits, and the wrapper reports it: the reply to its last exit report. */
        exited: (code = 0) =>
          Effect.suspend(() => {
            if (running === undefined || !tui.started) {
              throw new Error("The fake TUI has not started, so it cannot exit.");
            }
            return tui.exit({ code, signal: null }).pipe(
              Effect.andThen(Fiber.join(running)),
              Effect.flatMap(() => answered(reports.replies(AttachExited.name).at(-1))),
            );
          }),
        /** Resolves once the wrapper has closed the TUI, as it does on `regent detach`. */
        closed: tui.closed,
        /** Whether the TUI's program ran: the wrapper let it past its gate. */
        get ran() {
          return tui.ran;
        },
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
     * `socket` is where the extension reaches the daemon, when not its own socket: a proxy's.
     */
    const attachRunning = (threadId: string, options: { readonly socket?: string } = {}) =>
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
        makeExtension(
          options.socket === undefined
            ? wrapper.env
            : { ...wrapper.env, REGENT_SOCKET: options.socket },
        )(pi.api);
        yield* pi.emit("session_start", { reason: "startup" });
        yield* readOutsideDaemon(
          "the pi extension's adapter registers with the daemon over its own socket",
          world.regent.show(threadId),
          (detail) => detail.attach?.adapter === true,
        );
        return { wrapper, pi, tui };
      });

    return {
      world,
      /** The fake driver of the project's harness. */
      fake,
      alpha,
      idleThread,
      wrapperFor,
      here,
      attachRunning,
      /** Loads regent's extension into a fresh fake pi, as pi does on a session switch. */
      loadExtension: (env: Record<string, string>, sessionFile: string) => {
        const pi = makeFakePi(sessionFile);
        makeExtension(env)(pi.api);
        return pi;
      },
    };
  });

/** A parent with one child, each idle headless, and the agent credentials of each. */
export const setupFamily = (options: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupAttach(options);
    const { fake, world, idleThread } = fixture;
    const { thread: parent, process: parentProcess } = yield* idleThread;
    const spawned = single(
      yield* world.verbs.human.create({
        where: { project: "alpha" },
        task: "Review it.",
        role: "general",
        parent: { ref: parent.id },
      }),
    );
    const childProcess = yield* fake.started(spawned.thread.id);
    yield* childProcess.startTurn;
    yield* childProcess.endTurn("completed", "Reviewed.");
    yield* childProcess.handled;
    // The Reply reaches the parent through an effect: drain, so the family starts settled.
    yield* world.drain();
    const agentOf = (process: typeof parentProcess) => ({
      threadId: process.spec.threadId,
      token: process.spec.env["REGENT_TOKEN"]!,
      session: process.sessionRef,
    });
    return {
      ...fixture,
      parent,
      parentProcess,
      child: spawned.thread,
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

/** A lead role whose instructions run over several lines, as a role file's multiline string gives them. */
export const LEAD_ROLE = `instructions = """\nLead the project.\n\nDelegate each ticket.\n"""\n`;
/** The `<regent-role>` block `LEAD_ROLE` gives. */
export const LEAD_BLOCK =
  '<regent-role name="lead">\nLead the project.\n\nDelegate each ticket.\n</regent-role>';
/** How many `<regent-role>` blocks the texts hold in all. */
export const roleBlocksIn = (texts: ReadonlyArray<string | undefined>) =>
  texts.join("\n").split("<regent-role ").length - 1;
