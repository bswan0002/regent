/**
 * A stand-in for the Agent SDK's `query()`. It starts a real child through the Claude driver's
 * own spawn hook (so the pid, the watchdog, and exit are real), records the options and prompts
 * it gets, and lets the test play the SDK's message stream.
 */
import type {
  Options,
  query as sdkQuery,
  SDKUserMessage,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";

export interface FakeQuery {
  options: Options | undefined;
  readonly received: Array<SDKUserMessage>;
  push: (message: unknown) => void;
  interrupts: number;
  /** The slash commands Claude lists, skills among them. */
  readonly commands: Array<{
    readonly name: string;
    readonly aliases?: string[];
    readonly builtin?: boolean;
  }>;
  closed: boolean;
  /** What `setModel`, `setPermissionMode`, and `applyFlagSettings` were called with, in order. */
  readonly settings: Array<string>;
  /**
   * How `interrupt()` ends the turn: the iterator throws (`throws`), or Claude reports an
   * aborted result and keeps reading input (`result`), as the CLI did in the #8 spike. Claude
   * may also not end it (`ignored`), or never answer the call at all (`unanswered`).
   */
  interruptStyle: "throws" | "result" | "ignored" | "unanswered";
  /** The driver has handled every message pushed so far and waits for the next. */
  drained: () => boolean;
  /** Resolves once the driver has sent this many messages. */
  untilReceived: (count: number) => Promise<void>;
  /** Resolves once `drained` holds: the driver has handled every message pushed so far. */
  untilDrained: () => Promise<void>;
  /** The CLI exits by itself with this code, as on a crash. */
  exit: (code: number) => void;
  /** Resolves once a CLI that ignores its stop ignores TERM. */
  untilIgnoringStop: () => Promise<void>;
}

/**
 * How the fake CLI stops: it exits when its stdin closes, as a streaming CLI does, or it
 * ignores that and TERM alike (`ignores-stop`), so only KILL ends it.
 */
export type FakeCli = "exits-on-input-end" | "ignores-stop";

/** A stand-in for the SDK's `query()`: one per driver start. */
export const makeFakeQuery = (options: { readonly cli?: FakeCli } = {}) => {
  const ignoresStop = options.cli === "ignores-stop";
  const fake: FakeQuery = {
    options: undefined,
    received: [],
    push: () => {},
    interrupts: 0,
    commands: [],
    closed: false,
    settings: [],
    interruptStyle: "throws",
    drained: () => false,
    untilReceived: () => Promise.reject(new Error("query() was not called")),
    untilDrained: () => Promise.reject(new Error("query() was not called")),
    exit: () => {},
    untilIgnoringStop: () => Promise.reject(new Error("query() was not called")),
  };
  const query = ((params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    fake.options = params.options;
    // The fake CLI exits when its stdin closes, as a streaming CLI does, or with the code `exit`
    // writes to it. One that ignores its stop ignores TERM, which `sleep` inherits, then says so.
    const child: SpawnedProcess = params.options.spawnClaudeCodeProcess!({
      command: "/bin/sh",
      args: [
        "-c",
        ignoresStop ? "trap '' TERM; echo; exec sleep 600" : 'read -r code; exit "${code:-0}"',
      ],
      cwd: params.options.cwd!,
      env: params.options.env!,
      signal: new AbortController().signal,
    });
    // A CLI that exited by itself leaves the pipe closed under a later end.
    child.stdin.on("error", () => {});
    const ignoringStop = new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    fake.untilIgnoringStop = () => ignoringStop;
    let receivers: Array<{ readonly count: number; readonly resolve: () => void }> = [];
    fake.untilReceived = (count) =>
      fake.received.length >= count
        ? Promise.resolve()
        : new Promise((resolve) => receivers.push({ count, resolve }));
    fake.exit = (code) => {
      child.stdin.write(`${code}\n`);
    };
    void (async () => {
      for await (const message of params.prompt) {
        fake.received.push(message);
        const ready = receivers.filter((receiver) => receiver.count <= fake.received.length);
        receivers = receivers.filter((receiver) => receiver.count > fake.received.length);
        for (const receiver of ready) receiver.resolve();
      }
      child.stdin.end();
    })();
    const buffered: Array<IteratorResult<unknown>> = [];
    const waiting: Array<{
      resolve: (result: IteratorResult<unknown>) => void;
      reject: (error: Error) => void;
    }> = [];
    let failure: Error | undefined;
    const deliver = (result: IteratorResult<unknown>) => {
      const next = waiting.shift();
      if (next === undefined) buffered.push(result);
      else next.resolve(result);
    };
    fake.push = (message) => deliver({ done: false, value: message });
    fake.drained = () => buffered.length === 0 && waiting.length > 0;
    const drainers: Array<() => void> = [];
    fake.untilDrained = () =>
      fake.drained() ? Promise.resolve() : new Promise((resolve) => drainers.push(resolve));
    child.once("exit", () => deliver({ done: true, value: undefined }));
    return {
      next: () => {
        if (failure !== undefined) return Promise.reject(failure);
        const ready = buffered.shift();
        if (ready !== undefined) return Promise.resolve(ready);
        const waited = new Promise<IteratorResult<unknown>>((resolve, reject) =>
          waiting.push({ resolve, reject }),
        );
        for (const resolve of drainers.splice(0)) resolve();
        return waited;
      },
      return: () => Promise.resolve({ done: true, value: undefined }),
      [Symbol.asyncIterator]() {
        return this;
      },
      // Each `interruptStyle` ends the turn as the CLI was seen to.
      interrupt: () => {
        fake.interrupts++;
        if (fake.interruptStyle === "ignored") return Promise.resolve({ still_queued: [] });
        if (fake.interruptStyle === "unanswered") return new Promise(() => {});
        if (fake.interruptStyle === "result") {
          deliver({
            done: false,
            value: result({
              subtype: "error_during_execution",
              terminal_reason: "aborted_tools",
              errors: [],
            }),
          });
          return Promise.resolve({ still_queued: [] });
        }
        failure = new Error("Claude Code process aborted by user");
        for (const next of waiting.splice(0)) next.reject(failure);
        return Promise.resolve(undefined);
      },
      // The SDK's close sends TERM; this fake's CLI exits at once unless it ignores TERM.
      close: () => {
        fake.closed = true;
        child.kill(ignoresStop ? "SIGTERM" : "SIGKILL");
      },
      supportedCommands: () => Promise.resolve([...fake.commands]),
      setModel: (model: string) => {
        fake.settings.push(`model ${model}`);
        return Promise.resolve();
      },
      setPermissionMode: (mode: string) => {
        fake.settings.push(`mode ${mode}`);
        return Promise.resolve(undefined);
      },
      applyFlagSettings: (settings: { readonly effortLevel?: string | null }) => {
        fake.settings.push(`effort ${settings.effortLevel}`);
        return Promise.resolve();
      },
    };
  }) as unknown as typeof sdkQuery;
  return { fake, query };
};

export const result = (fields: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "done",
  terminal_reason: "completed",
  ...fields,
});
