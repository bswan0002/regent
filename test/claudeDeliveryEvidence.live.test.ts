/**
 * The live spike for headless Claude's delivery evidence (#407, spec #406, ADR-0017): the facts
 * its evidence reader (#415) relies on, proved on the real Claude Code with the Agent SDK's
 * streaming input, on Haiku. Opt-in: `vp run test:live` (see `liveFixture.ts`).
 *
 * - A streamed message's `uuid` becomes its transcript `user` row's `uuid`.
 * - Prompts queued behind a turn merge into one `user` row. Its `uuid` is the LAST prompt's, and
 *   `mergedSendUuids` lists the others. #407 assumed the first's; the reader must accept either
 *   field, so it doesn't depend on which.
 * - A steer (`priority: "next"`) absorbed mid-turn writes a `queued_command` attachment whose
 *   `source_uuid` is the steer's `uuid`.
 * - A prompt still queued when the process is killed leaves only a `queue-operation` `enqueue`
 *   row, with no uuid and no `user` row, and a resume doesn't run it.
 *
 * Each uuid is derived from a delivery id, as the Claude driver derives it, and each case also
 * asks the evidence reader (`src/claude/evidence.ts`) for its verdict on the real transcript.
 *
 * It drives `query()` itself, as `ClaudeDriver.ts` does, with no daemon: the facts are Claude's,
 * not regent's, and an assertion on the driver would hide which side a failure came from.
 *
 * Deviation from #407: it runs on the user's Claude login, as every Claude live test does, not a
 * scratch `CLAUDE_CONFIG_DIR`. Claude Code keys its keychain login to the config directory, so a
 * scratch one isn't logged in. `settingSources: []` loads none of the user's settings, hooks or
 * plugins, the cwd is a temp folder, and cleanup deletes the transcripts of that folder. Set
 * `CLAUDE_CONFIG_DIR` to a logged-in scratch directory to run it there instead.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives a real Claude Code and reads its transcript.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, describe, expect, it } from "@effect/vitest";
import { claudeEvidence } from "../src/claude/evidence.ts";
import { claudePromptUuid } from "../src/claude/promptUuid.ts";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import { scrubbedEnv } from "../src/env.ts";
import { CLAUDE_MODEL, CLEANUP_TIMEOUT, LIVE, POLL, SCENARIO_TIMEOUT } from "./liveFixture.ts";

type Row = Record<string, any>;
type Uuid = NonNullable<SDKUserMessage["uuid"]>;

const made: Array<string> = [];
const env = scrubbedEnv(process.env);

const claudePath = () =>
  NodeChildProcess.execFileSync("which", ["claude"], { encoding: "utf8" }).trim();

/** Each uuid's delivery id: the uuid is derived from it, as the Claude driver derives it. */
const deliveryIds = new Map<string, string>();
const newUuid = () => {
  const deliveryId = NodeCrypto.randomUUID();
  const uuid = claudePromptUuid(deliveryId) as Uuid;
  deliveryIds.set(uuid, deliveryId);
  return uuid;
};

/** A Bash call that holds the turn open for `seconds`, so prompts can queue behind it. */
const holdTurn = (seconds: number, then: string) =>
  `Use the Bash tool, in the foreground (not in the background), to run exactly: sleep ${seconds} ; then ${then}`;

/**
 * One Claude Code process on a fresh session in its own temp folder, fed by a streaming input
 * that the test pushes user messages into.
 */
const startClaude = (options: { readonly cwd?: string; readonly resume?: string } = {}) => {
  const cwd =
    options.cwd ??
    (() => {
      const dir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-live-evidence-")),
      );
      made.push(dir);
      return dir;
    })();
  const session = options.resume ?? NodeCrypto.randomUUID();
  const waiting: Array<SDKUserMessage> = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const input: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (waiting.length > 0) yield waiting.shift()!;
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },
  };
  let child: NodeChildProcess.ChildProcess | undefined;
  const running = query({
    prompt: input,
    options: {
      pathToClaudeCodeExecutable: claudePath(),
      cwd,
      env,
      model: CLAUDE_MODEL,
      ...(options.resume === undefined ? { sessionId: session } : { resume: session }),
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      settingSources: [],
      stderr: () => {},
      // Its own process group, so the kill below reaches the CLI and its Bash children only.
      spawnClaudeCodeProcess: (spawn) => {
        child = NodeChildProcess.spawn(spawn.command, spawn.args, {
          cwd: spawn.cwd ?? cwd,
          env: spawn.env as NodeJS.ProcessEnv,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
          signal: spawn.signal,
        });
        return child as any;
      },
    },
  });
  const messages: Array<SDKMessage> = [];
  const reading = (async () => {
    try {
      for await (const message of running) messages.push(message);
    } catch {
      // A killed process ends the stream with an error; the test asserts on the transcript.
    }
  })();
  const results = () =>
    messages.filter(
      (message): message is Extract<SDKMessage, { type: "result" }> => message.type === "result",
    );
  const lifecycle = (ref: string, state: string) =>
    messages.some(
      (message) =>
        (message as Row).type === "command_lifecycle" &&
        (message as Row).command_uuid === ref &&
        (message as Row).state === state,
    );
  const toolStarted = () =>
    messages.some(
      (message) =>
        message.type === "assistant" &&
        message.message.content.some(
          (block: { type: string; name?: string }) =>
            block.type === "tool_use" && block.name === "Bash",
        ),
    );
  return {
    cwd,
    session,
    push: (text: string, uuid: Uuid, priority: "later" | "next" = "later") => {
      waiting.push({
        type: "user",
        message: { role: "user", content: text },
        parent_tool_use_id: null,
        priority,
        uuid,
        session_id: session,
      });
      wake?.();
    },
    /** Waits until `count` turns have ended. */
    resultsAtLeast: (count: number) =>
      expect.poll(() => results().length, POLL).toBeGreaterThanOrEqual(count),
    results,
    /** Waits until the running turn has started its Bash call. */
    toolStarted: () => expect.poll(toolStarted, POLL).toBe(true),
    /** Waits until Claude reports this command in that lifecycle state. */
    lifecycle: (ref: string, state: string) =>
      expect.poll(() => lifecycle(ref, state), POLL).toBe(true),
    /** Ends the input, so the CLI exits, and waits for its messages to end. */
    end: async () => {
      ended = true;
      wake?.();
      await reading;
    },
    /** SIGKILLs the process group this run spawned, by its captured pid. */
    kill: async () => {
      process.kill(-child!.pid!, "SIGKILL");
      ended = true;
      wake?.();
      await reading;
    },
    /** The evidence reader's verdict on each prompt, by its uuid, from the transcript. */
    verdicts: (...uuids: ReadonlyArray<string>) => {
      const read = claudeEvidence(
        claudeTranscriptPath(env, cwd, session),
        uuids.map((uuid) => ({ deliveryId: deliveryIds.get(uuid)!, text: "", sentAt: 0 })),
      );
      return uuids.map((uuid) => read?.[deliveryIds.get(uuid)!]);
    },
    rows: (): Array<Row> => {
      const file = claudeTranscriptPath(env, cwd, session);
      if (!NodeFS.existsSync(file)) return [];
      return NodeFS.readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    },
  };
};

const userRows = (rows: ReadonlyArray<Row>) => rows.filter((row) => row.type === "user");
const textOf = (row: Row): string => {
  const content = row.message?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part: Row) => part.text ?? "").join("") : "";
};

describe.skipIf(!LIVE)("Claude delivery evidence, live (#407)", () => {
  afterAll(() => {
    for (const dir of made) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
      NodeFS.rmSync(NodePath.dirname(claudeTranscriptPath(env, dir, "x")), {
        recursive: true,
        force: true,
      });
    }
  }, CLEANUP_TIMEOUT);

  it(
    "a streamed message's uuid becomes its user row's uuid",
    async () => {
      const claude = startClaude();
      const ref = newUuid();
      claude.push("Reply with exactly: ONE", ref);
      await claude.resultsAtLeast(1);
      await claude.end();
      const rows = userRows(claude.rows()).filter((row) => row.uuid === ref);
      expect(rows.map(textOf)).toEqual(["Reply with exactly: ONE"]);
      expect(claude.verdicts(ref)).toEqual(["read"]);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "prompts queued behind a turn merge into one user row: the last's uuid, the rest in mergedSendUuids",
    async (context) => {
      const claude = startClaude();
      const [first, second, third] = [newUuid(), newUuid(), newUuid()];
      claude.push(holdTurn(15, "reply DONE-A"), first);
      await claude.toolStarted();
      claude.push("Reply with exactly: B", second);
      claude.push("Reply with exactly: C", third);
      await claude.lifecycle(third, "queued");
      await claude.resultsAtLeast(2);
      await claude.end();
      const merged = claude.results()[1]!.user_message_uuids ?? [];
      if (merged.length < 2) {
        context.skip(
          `Claude ran the queued prompts as separate turns (${JSON.stringify(merged)}), so merging could not be forced`,
        );
      }
      expect(merged).toEqual([second, third]);
      const rows = userRows(claude.rows());
      expect(rows.filter((row) => row.uuid === second)).toEqual([]);
      const row = rows.find((candidate) => candidate.uuid === third);
      expect(row?.mergedSendUuids).toEqual([second]);
      expect(textOf(row!)).toBe("Reply with exactly: B\nReply with exactly: C");
      expect(claude.verdicts(first, second, third)).toEqual(["read", "read", "read"]);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "a steer absorbed mid-turn writes a queued_command row whose source_uuid is the steer's",
    async () => {
      const claude = startClaude();
      const [prompt, steer] = [newUuid(), newUuid()];
      claude.push(
        holdTurn(12, "use the Bash tool again to run exactly: echo second ; then reply DONE."),
        prompt,
      );
      await claude.toolStarted();
      claude.push("Also say STEERED in your final reply.", steer, "next");
      await claude.lifecycle(steer, "started");
      await claude.resultsAtLeast(1);
      await claude.end();
      const rows = claude.rows();
      const absorbed = rows.filter(
        (row) => row.type === "attachment" && row.attachment?.type === "queued_command",
      );
      expect(absorbed.map((row) => row.attachment.source_uuid)).toEqual([steer]);
      // Absorbed, it never becomes a user row of its own.
      expect(userRows(rows).filter((row) => row.uuid === steer)).toEqual([]);
      expect(claude.results()).toHaveLength(1);
      expect(claude.verdicts(prompt, steer)).toEqual(["read", "read"]);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "a prompt still queued when the process is killed leaves no user row, and a resume doesn't run it",
    async () => {
      const claude = startClaude();
      const [running, queued] = [newUuid(), newUuid()];
      claude.push(holdTurn(45, "reply DONE-A"), running);
      await claude.toolStarted();
      claude.push("Reply with exactly: QUEUED-B", queued);
      await claude.lifecycle(queued, "queued");
      await claude.kill();

      const killed = claude.rows();
      expect(userRows(killed).filter((row) => row.uuid === queued)).toEqual([]);
      expect(userRows(killed).some((row) => textOf(row).includes("QUEUED-B"))).toBe(false);
      // What it does leave: an enqueue with the text and no uuid.
      expect(
        killed.filter((row) => row.type === "queue-operation" && row.content?.includes("QUEUED-B")),
      ).toMatchObject([{ operation: "enqueue" }]);
      expect(claude.verdicts(running, queued)).toEqual(["read", "unread"]);

      const resumed = startClaude({ cwd: claude.cwd, resume: claude.session });
      const next = newUuid();
      resumed.push("Reply with exactly: RESUMED-C", next);
      await resumed.resultsAtLeast(1);
      await resumed.end();
      expect(resumed.results().map((result) => result.user_message_uuids)).toEqual([[next]]);
      const after = userRows(resumed.rows());
      expect(after.filter((row) => row.uuid === queued)).toEqual([]);
      expect(after.some((row) => textOf(row).includes("QUEUED-B"))).toBe(false);
    },
    SCENARIO_TIMEOUT,
  );
});
