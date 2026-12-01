/**
 * Plays a Daemon that starts a Headless Claude process and is then killed: it starts a stand-in
 * CLI through the real Claude Driver's spawn hook (so the pipe watchdog is real), prints the
 * CLI's pid, and waits. The watchdog test SIGKILLs it.
 */
import type { Options, query as sdkQuery, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import { makeClaudeDriver } from "../../src/claude/ClaudeDriver.ts";

/** A `query()` whose CLI ignores its pipes closing, as the real CLI keeps working. */
const query = ((params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
  params.options.spawnClaudeCodeProcess!({
    command: "/bin/sh",
    args: ["-c", "trap '' HUP; while :; do sleep 1; done"],
    cwd: params.options.cwd!,
    env: params.options.env!,
    signal: new AbortController().signal,
  });
  return {
    next: () => new Promise<IteratorResult<unknown>>(() => {}),
    return: () => Promise.resolve({ done: true, value: undefined }),
    [Symbol.asyncIterator]() {
      return this;
    },
    interrupt: () => Promise.resolve(undefined),
    close: () => {},
  };
}) as unknown as typeof sdkQuery;

const env = { PATH: process.env["PATH"] ?? "" };
const driver = makeClaudeDriver({ query, claudePath: "/usr/local/bin/claude-fake" });

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const process_ = yield* driver.start({
        threadId: "watchdog",
        cwd: process.cwd(),
        model: "claude-opus-5-5",
        permissionMode: "manual",
        sessionRef: undefined,
        mustResume: false,
        launchArgs: [],
        env,
      });
      process.stdout.write(`${process_.pid}\n`);
      return yield* Effect.never;
    }),
  ),
);
