/**
 * Who the CLI speaks for (ticket #7, from #6's review). A Harness's children inherit
 * `REGENT_THREAD` and `REGENT_TOKEN`, so a `regent` run from an agent's shell must never speak
 * as `ben`: Ben speaking resets the Wake budget, and an agent could reset its own.
 *
 * - Neither variable set: Ben's own shell, so the CLI is `ben`.
 * - Both set, and the shell names its Harness session: the CLI sends as that Thread, with the
 *   credentials an Adapter would use (`agentIdentity.ts`). Each Harness sets its session in its
 *   model's shells and overwrites the value it inherited, so a nested Harness of the same kind
 *   names its own session, which the Daemon refuses (#234):
 *   - Claude Code: `CLAUDE_CODE_SESSION_ID`, the session id.
 *   - pi: `PI_SESSION_FILE`, the session file (since pi 0.82.0). Its bash tool deletes the
 *     inherited `PI_SESSION_*` before it sets its own, and sets none when its session env is off.
 *     pi's `!` commands set none either, so Ben's `!regent` in a pi TUI refuses. A package's
 *     shell tool that replaces bash must do the same, or `regent` there refuses: delete
 *     `PI_SESSION_ID` and `PI_SESSION_FILE` from the env it inherited, then set `PI_SESSION_FILE`
 *     to `ctx.sessionManager.getSessionFile()` (and `PI_SESSION_ID` to `getSessionId()`) for each
 *     command. regent's extension does not export its session itself: a nested pi whose shell
 *     tool sets none would then pass for the Thread.
 *   - Codex: `CODEX_THREAD_ID`, the Codex thread. Codex drops `*TOKEN*` variables from its
 *     shells, so the Codex Driver puts `REGENT_TOKEN` back with the thread's
 *     `shell_environment_policy.set`. A Codex shell in a `workspace-write` sandbox cannot reach
 *     the Daemon's socket at all (Codex spike, Q1 #1j): only a `bypassPermissions` Thread, or a
 *     command the agent escalates out of the sandbox, gets this far. regent leaves the sandbox
 *     closed: an open socket would also let the agent unset these variables and speak as `ben`.
 * - A shell that names the sessions of two Harnesses belongs to one Harness started inside
 *   another, such as a pi started from a Claude agent's shell: pi leaves
 *   `CLAUDE_CODE_SESSION_ID` as it found it, which would otherwise pass for the Claude Thread.
 *   It refuses.
 * - Otherwise (no session, or one variable alone): it cannot prove which Thread it is, so it
 *   refuses rather than fall back to `ben`.
 * - A Hook's shell (ADR-0015) has the run's credential in `REGENT_HOOK_CREDENTIAL` and neither
 *   agent variable: the CLI sends the credential in its `hello`, and the Daemon takes its
 *   commands as `hook:<name>`. A shell with the credential and an agent's variables refuses, so an
 *   agent's shell cannot pass for a Hook.
 *
 * This guards Ben's own CLI from an agent's shell. It is not authentication: the socket accepts
 * anything the user's processes send, and a process that unsets the agent variables is `ben`.
 * The session proof covers the shells a Harness's own tools run. A nested Harness's other
 * children, such as a pi extension's subprocesses or a Codex hook, inherit the parent's session
 * variables unchanged, and so do the shells of a Harness this list does not know, or of a
 * package's shell tool that sets no session. Such a shell inside a Claude agent's shows only the
 * inherited `CLAUDE_CODE_SESSION_ID`, so it passes for the Claude Thread. A Codex stdio MCP
 * server gets none of the agent's variables (Codex spike, Q3 #4), so a command it runs is `ben`.
 *
 * Prior art, t3code at commit 73c1866: t3code's CLI has no agent-shell guard. Its agents act only
 * through MCP tools that carry a per-session bearer token
 * (`apps/server/src/mcp/McpSessionRegistry.ts:122-221`), so a shell command is always the user.
 * Its latest main (fe0a648) reads `T3CODE_THREAD_ID`, which it puts in Codex shells with
 * `shell_environment_policy.set` as regent does `REGENT_TOKEN`, only to name the sender of a
 * `t3 workflow signal` (`apps/server/src/cli/workflow.ts:271`); it proves nothing.
 * Deviation: regent's agents can run `regent` from their shell, so the CLI reuses the Adapter's
 * credentials (`agentIdentity.ts`) rather than trust the shell.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AgentCredentials } from "../adapters/agentIdentity.ts";
import type { ConnectOptions } from "../client/Connection.ts";
import { HOOK_CREDENTIAL_VARIABLE } from "../hooks/HookRuns.ts";

/** A command refused in an agent's shell, before anything reaches the Daemon. */
export class AgentShellRefused extends Schema.TaggedError<AgentShellRefused>()(
  "AgentShellRefused",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface ShellEnv {
  readonly REGENT_THREAD?: string | undefined;
  readonly REGENT_TOKEN?: string | undefined;
  readonly CLAUDE_CODE_SESSION_ID?: string | undefined;
  readonly PI_SESSION_FILE?: string | undefined;
  readonly PI_SESSION_ID?: string | undefined;
  readonly CODEX_THREAD_ID?: string | undefined;
  readonly CODEX_SESSION_ID?: string | undefined;
  readonly [HOOK_CREDENTIAL_VARIABLE]?: string | undefined;
}

export type ShellIdentity =
  | { readonly kind: "ben" }
  | { readonly kind: "agent"; readonly from: AgentCredentials }
  | { readonly kind: "hook"; readonly credential: string }
  | { readonly kind: "refused"; readonly reason: string };

const IN_AGENT_SHELL =
  "This shell belongs to a regent Thread (REGENT_THREAD or REGENT_TOKEN is set), so regent will not act for the human from it.";
/**
 * Each Harness's session variables in its model's shells: `proof` names the session the Daemon
 * checks, and any of `marks` shows the Harness is there.
 */
const HARNESS_SESSIONS: ReadonlyArray<{
  readonly proof: keyof ShellEnv;
  readonly marks: ReadonlyArray<keyof ShellEnv>;
}> = [
  { proof: "CLAUDE_CODE_SESSION_ID", marks: ["CLAUDE_CODE_SESSION_ID"] },
  { proof: "PI_SESSION_FILE", marks: ["PI_SESSION_FILE", "PI_SESSION_ID"] },
  { proof: "CODEX_THREAD_ID", marks: ["CODEX_THREAD_ID", "CODEX_SESSION_ID"] },
];

const IN_HOOK_SHELL = `This shell belongs to a regent Hook (${HOOK_CREDENTIAL_VARIABLE} is set), so regent acts for the Hook, not the human.`;

export const shellIdentity = (env: ShellEnv): ShellIdentity => {
  const threadId = env.REGENT_THREAD ?? "";
  const token = env.REGENT_TOKEN ?? "";
  const hook = env[HOOK_CREDENTIAL_VARIABLE] ?? "";
  if (hook !== "") {
    return threadId === "" && token === ""
      ? { kind: "hook", credential: hook }
      : {
          kind: "refused",
          reason: `${IN_AGENT_SHELL} It also holds a Hook's credential, which only a Hook's own shell may present.`,
        };
  }
  if (threadId === "" && token === "") return { kind: "ben" };
  const present = HARNESS_SESSIONS.filter(({ marks }) =>
    marks.some((name) => (env[name] ?? "") !== ""),
  );
  if (present.length > 1) {
    return {
      kind: "refused",
      reason: `${IN_AGENT_SHELL} It names the sessions of two Harnesses, so it belongs to one started inside another, which cannot act for the Thread.`,
    };
  }
  const session = present[0] === undefined ? "" : (env[present[0].proof] ?? "");
  if (threadId !== "" && token !== "" && session !== "") {
    return { kind: "agent", from: { threadId, token, session } };
  }
  return {
    kind: "refused",
    reason: `${IN_AGENT_SHELL} It cannot prove which Thread it is either. Agents send Messages with the regent_send tool.`,
  };
};

/** Why a command only Ben may run is refused here, or undefined in Ben's own shell. */
export const benOnly = (env: ShellEnv, what: string): string | undefined => {
  const kind = shellIdentity(env).kind;
  if (kind === "ben") return undefined;
  return `${kind === "hook" ? IN_HOOK_SHELL : IN_AGENT_SHELL} Only the human can ${what}, from their own shell.`;
};

/** Fails with `AgentShellRefused` for `reason`, such as `benOnly`'s, and succeeds without one. */
export const refuseUnless = (reason: string | undefined): Effect.Effect<void, AgentShellRefused> =>
  reason === undefined ? Effect.void : Effect.fail(new AgentShellRefused({ reason }));

/** How this shell's CLI connects: as itself, with a Hook's credential when it has one. */
export const cliConnectOptions = (env: ShellEnv): ConnectOptions => {
  const identity = shellIdentity(env);
  return identity.kind === "hook"
    ? { client: "cli", hook: { credential: identity.credential } }
    : { client: "cli" };
};

/**
 * How human-readable output names a sender, requester, or turn origin. `ben` is "you" in Ben's
 * shell, and "the human" in an agent's, which must not read "you" as itself. Other ids print as
 * given; `--json` keeps `ben`.
 */
export const partyNamer = (env: ShellEnv): ((id: string | undefined) => string) => {
  const human = shellIdentity(env).kind === "ben" ? "you" : "the human";
  return (id) => (id === "ben" ? human : String(id));
};
