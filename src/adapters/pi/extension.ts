/**
 * The pi adapter: a pi extension the pi driver loads from this repo path with `-e` (#1,
 * "adapters"). In a session regent launched (`REGENT_THREAD` set) it registers `regent_send` and
 * `regent_threads` and handshakes with the daemon at `session_start`. In any other session it
 * does nothing, so the user's own pi sessions are unaffected.
 *
 * In an attached TUI (no `REGENT_HEADLESS`), it is also the Thread's delivery path and Turn
 * ledger (#9; #1, "adapters"): it registers as the live adapter, delivers pushed Messages with
 * `pi.sendMessage(..., {triggerTurn, deliverAs})`, aborts the turn for an interrupt, and
 * reports `input{source}`, each turn's start (with what started it), each delivery pi read,
 * and each turn's end at `agent_settled`, with who stopped an aborted one. As each turn starts
 * (`before_agent_start`), it fetches the role's instructions when still due (#842) and the quiet
 * Messages waiting, and adds them to the turn as a `nextTurn` message, as Claude's
 * `UserPromptSubmit` hook does (#231). Headless pi Threads get their Messages from the driver's
 * RPC prompt, and the driver keeps their ledger.
 *
 * In both modes it puts regent's context back (#44, "Context after compaction and `/clear`";
 * the registry's `adapter` method): after a compaction, and after `/new`, it sends the context
 * reminder the daemon composes as a message for the next turn.
 *
 * A TUI that is closed mid-turn (its Rex block closing sends SIGHUP) aborts the turn on the
 * way out. That abort is not the user's Esc, so the extension reports no end for it: the turn stays
 * open, and the wrapper's exit report detaches the Thread as died mid-turn (#1, "detach").
 *
 * Follows t3code's generated pi extension (`packages/provider-pi/src/server/mcpExtensionSource.ts`,
 * commit 73c1866):
 * - Tools are registered in the factory, because pi keeps the first registration of a name
 *   (`:503-521`), and the factory re-runs on session replacement.
 * - It warns instead of failing when its env is missing (`:417-427`), and retries a failed
 *   connection later rather than at load.
 * - `exposure: "direct"` keeps the tools loaded up front, pi's counterpart of Claude Code's
 *   `alwaysLoad`.
 * Deviations: t3code's extension is generated into a cache directory and bridges to an HTTP MCP
 * endpoint with a bearer token. regent's lives in the repo and talks to the daemon socket through
 * the same `AgentLink` as the Claude adapter, proving its Thread with the launch token and the
 * session file (`agentIdentity.ts`).
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type { HarnessReminderKind } from "../../requests/reminder.ts";
import * as Fiber from "effect/Fiber";
import type { AdapterEvent } from "../adapterEvent.ts";
import type { AdapterFrame } from "../AdapterHub.ts";
import * as AgentLink from "../AgentLink.ts";
import { DELIVERY_MESSAGE_TYPE } from "../../pi/evidence.ts";
import { PI_HARNESS } from "../../pi/harness.ts";

export type PiEventName =
  | "session_start"
  | "session_shutdown"
  | "session_compact"
  | "input"
  | "before_agent_start"
  | "agent_start"
  | "message_start"
  | "message_end"
  | "turn_end"
  | "agent_settled";

/** The parts of pi's `ExtensionAPI` this extension uses. */
export interface PiExtensionApi {
  readonly on: (
    event: PiEventName,
    handler: (event: unknown, ctx: PiContext) => Promise<void> | void,
  ) => void;
  readonly registerTool: (tool: PiTool) => void;
  readonly sendMessage?: (
    message: {
      readonly customType: string;
      readonly content: string;
      readonly display: boolean;
      readonly details: Record<string, unknown>;
    },
    options: {
      readonly triggerTurn: boolean;
      readonly deliverAs: "steer" | "followUp" | "nextTurn";
    },
  ) => void;
}

export interface PiContext {
  readonly hasUI?: boolean;
  /** The active model; pi's `--model` takes it as `provider/id`. */
  readonly model?: { readonly provider: string; readonly id: string };
  readonly sessionManager: { readonly getSessionFile: () => string | undefined };
  readonly ui?: {
    readonly notify?: (message: string, level: "info" | "warning" | "error") => void;
  };
  readonly abort?: () => void;
  readonly hasPendingMessages?: () => boolean;
}

export interface PiToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly details: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface PiTool {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: ReadonlyArray<string>;
  readonly exposure?: "direct";
  readonly parameters: unknown;
  readonly execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiContext | undefined,
  ) => Promise<PiToolResult>;
}

export interface PiExtensionEnv {
  readonly REGENT_THREAD?: string | undefined;
  readonly REGENT_TOKEN?: string | undefined;
  readonly REGENT_SOCKET?: string | undefined;
  /** Set for a headless launch; absent in an attached TUI. */
  readonly REGENT_HEADLESS?: string | undefined;
}

/** The custom message type of the context reminder, which is no delivery. */
export const CONTEXT_MESSAGE_TYPE = "regent-context";

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
const text = (value: unknown, key: string): string | undefined => {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
};

/** The delivery a regent custom message carries, if `message` is one. */
const deliveryOf = (message: unknown): string | undefined =>
  text(message, "customType") === DELIVERY_MESSAGE_TYPE
    ? text(field(message, "details"), "deliveryId")
    : undefined;

const assistantText = (message: unknown): string | undefined => {
  const content = field(message, "content");
  if (typeof content === "string") return content.length > 0 ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const joined = content
    .filter((block) => text(block, "type") === "text")
    .map((block) => text(block, "text") ?? "")
    .join("");
  return joined.length > 0 ? joined : undefined;
};

/**
 * Set once the process is going down on a signal (a Rex block closing sends SIGHUP). The
 * extension factory re-runs on session replacement, so the listeners are added once per process.
 */
let shuttingDown = false;
let signalsWatched = false;
const watchSignals = () => {
  if (signalsWatched) return;
  signalsWatched = true;
  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    process.on(signal, () => {
      shuttingDown = true;
    });
  }
};

const result = (reply: AgentLink.ToolReply): PiToolResult => ({
  content: [{ type: "text", text: reply.text }],
  details: {},
  ...(reply.isError ? { isError: true } : {}),
});

/** The extension, for an env and version overrides; pi calls the default export. */
export const makeExtension =
  (env: PiExtensionEnv, overrides: Pick<AgentLink.AgentLinkOptions, "protocol" | "build"> = {}) =>
  (pi: PiExtensionApi): void => {
    const threadId = env.REGENT_THREAD ?? "";
    const token = env.REGENT_TOKEN ?? "";
    const socketPath = env.REGENT_SOCKET ?? "";
    if (threadId === "") return;
    if (token === "" || socketPath === "") {
      pi.on("session_start", (_event, ctx) => {
        ctx.ui?.notify?.(
          "regent: REGENT_TOKEN or REGENT_SOCKET is missing, so Regent tools are off.",
          "warning",
        );
      });
      return;
    }
    let session: string | undefined;
    let model: string | undefined;
    /**
     * Injects the context reminder (`requests/reminder.ts`) as a custom message that rides with
     * the next turn's prompt, so it neither starts a turn nor counts as a delivery. After an
     * overflow compaction pi retries the cut turn at once, so the reminder comes a turn later.
     */
    const remind = async (kind: HarnessReminderKind) => {
      const reminder = await Effect.runPromise(link.contextReminder(kind));
      if (reminder !== undefined) forNextTurn(CONTEXT_MESSAGE_TYPE, reminder);
    };
    /** A message pi adds to the next run it prepares, after its prompt, starting no turn. */
    const forNextTurn = (customType: string, content: string) =>
      pi.sendMessage?.(
        { customType, content, display: true, details: {} },
        { triggerTurn: false, deliverAs: "nextTurn" },
      );
    const link = AgentLink.make({
      socketPath,
      threadId,
      token,
      harness: "pi",
      session: () => session,
      model: () => model,
      ...overrides,
    });
    const remember = (ctx: PiContext | undefined) => {
      const file = ctx?.sessionManager.getSessionFile();
      if (file !== undefined) session = file;
      if (ctx?.model !== undefined) model = `${ctx.model.provider}/${ctx.model.id}`;
    };

    for (const tool of AgentLink.agentTools(PI_HARNESS.subagentTool)) {
      pi.registerTool({
        name: tool.name,
        label: tool.label,
        description: tool.description,
        promptSnippet: tool.promptSnippet,
        ...(tool.promptGuidelines === undefined
          ? {}
          : { promptGuidelines: [...tool.promptGuidelines] }),
        exposure: "direct",
        parameters: tool.inputSchema,
        execute: async (_id, params, _signal, _onUpdate, ctx) => {
          remember(ctx);
          return result(await Effect.runPromise(tool.run(link, params as Record<string, unknown>)));
        },
      });
    }

    const attached = env.REGENT_HEADLESS !== "1";
    // Reports go out one at a time, in the order pi emitted them.
    let reports: Promise<void> = Promise.resolve();
    let listening: Fiber.Fiber<void> | undefined;
    let context: PiContext | undefined;

    pi.on("session_start", async (event, ctx) => {
      const previous = session;
      remember(ctx);
      context = ctx;
      // A switch within this process (`/new`, `/resume`, `/fork`) re-runs the factory with no
      // memory, so the previous file comes from the event; the Thread still knows it.
      const before = text(event, "previousSessionFile") ?? previous;
      if (attached && before !== undefined && session !== undefined && before !== session) {
        await report({ type: "session-changed", sessionRef: session }, before);
      }
      const state = await Effect.runPromise(link.handshake);
      if (state.state !== "connected") {
        ctx.ui?.notify?.(`regent: ${state.state}: ${state.reason}`, "warning");
      }
      // `/new` starts an empty session: it gets the full task back (#44, story 48).
      if (text(event, "reason") === "new") await remind("clear");
      if (attached && state.state !== "inert" && listening === undefined) {
        listening = Effect.runFork(link.listen(onFrame));
      }
    });
    // Compaction summarised what the Thread owes: put it back for the next turn (#44, story 47).
    pi.on("session_compact", () => remind("compact"));
    pi.on("session_shutdown", async () => {
      const fiber = listening;
      listening = undefined;
      if (fiber !== undefined) await Effect.runPromise(Fiber.interrupt(fiber));
      await reports;
      await Effect.runPromise(link.close);
    });
    if (!attached) return;
    watchSignals();

    /** Runs `effect` after every report before it, in order. */
    function inTurn<A>(effect: Effect.Effect<A>) {
      const ran = reports.then(() => Effect.runPromise(effect));
      reports = ran.then(() => undefined);
      return ran;
    }
    function report(event: AdapterEvent, session?: string) {
      return inTurn(link.report(event, session));
    }

    /** Deliveries pushed and not yet read by pi. */
    const unread = new Set<string>();
    let lastInput: string | undefined;
    let trigger: { readonly deliveryId?: string; readonly source?: string } | undefined;
    let turnId: string | undefined;
    let finalText: string | undefined;
    let failed = false;
    /** How the turn's last assistant message stopped: `aborted` when the abort cut it. */
    let lastStop: string | undefined;
    /** A `turn_end` in this run said it was aborted: `agent_settled.aborted` is sometimes missing. */
    let turnAborted = false;
    /** regent aborted the running turn, for an interrupt-mode Message. */
    let regentAbort = false;

    function onFrame(frame: AdapterFrame) {
      if (frame.type === "interrupt") {
        if (turnId === undefined) return;
        regentAbort = true;
        context?.abort?.();
        return;
      }
      unread.add(frame.deliveryId);
      pi.sendMessage?.(
        {
          customType: DELIVERY_MESSAGE_TYPE,
          content: frame.prompt,
          display: true,
          details: { deliveryId: frame.deliveryId },
        },
        { triggerTurn: true, deliverAs: frame.deliverAs },
      );
    }

    pi.on("input", (event) => {
      lastInput = text(event, "source");
      return report({ type: "input", source: lastInput ?? "unknown" });
    });
    pi.on("before_agent_start", async (event) => {
      const deliveryId =
        text(event, "messageType") === "custom" ? deliveryOf(field(event, "message")) : undefined;
      trigger =
        deliveryId !== undefined
          ? { deliveryId }
          : lastInput === undefined
            ? {}
            : { source: lastInput };
      lastInput = undefined;
      // What waits to join a turn joins this one, however it started (#231). The daemon counts it
      // given once told pi holds it (#846), so an answer that came too late stays due; only a pi
      // that can take it asks.
      if (pi.sendMessage === undefined) return;
      const joined = await inTurn(link.turnStarting(deliveryId));
      if (joined === undefined) return;
      forNextTurn(DELIVERY_MESSAGE_TYPE, joined.text);
      // Not awaited: it goes out before the turn's start, as reports keep their order.
      if (joined.take !== undefined) void report({ type: "joined-taken", take: joined.take });
    });
    pi.on("agent_start", () => {
      turnId = SecureRandom.uuidV4Unsafe();
      finalText = undefined;
      failed = false;
      lastStop = undefined;
      turnAborted = false;
      const started = trigger ?? {};
      trigger = undefined;
      return report({ type: "turn-started", turnId, ...started });
    });
    pi.on("message_start", (event) => {
      const deliveryId = deliveryOf(field(event, "message"));
      if (deliveryId === undefined) return;
      unread.delete(deliveryId);
      return report({ type: "delivery-read", deliveryId });
    });
    pi.on("message_end", (event) => {
      const message = field(event, "message");
      if (text(message, "role") !== "assistant") return;
      lastStop = text(message, "stopReason");
      if (lastStop === "error") failed = true;
      finalText = assistantText(message) ?? finalText;
    });
    pi.on("turn_end", (event) => {
      if (text(event, "outcome") === "aborted") turnAborted = true;
    });
    pi.on("agent_settled", (event, ctx) => {
      // Going down on a signal: the turn was cut off, not finished or stopped by the user.
      if (shuttingDown || turnId === undefined) return;
      // An abort that lands after the last answer finished (a `/quit` during pi's settle) cut
      // nothing: the turn completed.
      // pi does not always set `agent_settled.aborted` (amendment 6 of #1), so an aborted
      // `turn_end` counts too.
      const aborted =
        regentAbort ||
        ((field(event, "aborted") === true || turnAborted) && lastStop === "aborted");
      // pi holds nothing more, so a delivery it never read is gone.
      const dropped = ctx.hasPendingMessages?.() === true ? [] : [...unread];
      for (const deliveryId of dropped) unread.delete(deliveryId);
      const ended: AdapterEvent = {
        type: "turn-ended",
        turnId,
        outcome: aborted ? "interrupted" : failed ? "failed" : "completed",
        ...(aborted ? { abortedBy: regentAbort ? "regent" : "human" } : {}),
        ...(finalText === undefined ? {} : { finalText }),
        dropped,
      };
      turnId = undefined;
      regentAbort = false;
      return report(ended);
    });
  };

export default makeExtension(process.env);
