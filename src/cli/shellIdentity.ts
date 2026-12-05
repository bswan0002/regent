/**
 * Who the CLI speaks for (ticket #7, from #6's review). A harness's children inherit
 * `REGENT_THREAD` and `REGENT_TOKEN`, so a `regent` run from an agent's shell must never speak
 * as `human`: the user speaking resets the Wake budget, and an agent could reset its own.
 *
 * - Neither variable set: the user's own shell, so the CLI is `human`.
 * - Both set, and the shell names its harness session (the registry's `shellSession`): the CLI
 *   sends as that Thread, with the credentials an adapter would use (`agentIdentity.ts`). A
 *   harness of the same kind started inside the agent's shell names its own session, which the
 *   daemon refuses (#234).
 * - Two harnesses' sessions: one harness started inside another's shell, such as a pi inside a
 *   Claude agent's, where pi leaves `CLAUDE_CODE_SESSION_ID` as it found it. It refuses.
 * - Otherwise (no session, or one variable alone): it cannot prove which Thread it is, so it
 *   refuses rather than fall back to `human`.
 * - A hook's shell (ADR-0015) has the run's credential in `REGENT_HOOK_CREDENTIAL` and neither
 *   agent variable: the CLI sends the credential in its `hello`, and the daemon takes its
 *   commands as `hook:<name>`. A shell with the credential and an agent's variables refuses, so an
 *   agent's shell cannot pass for a hook.
 *
 * Codex drops `*TOKEN*` variables from its shells, so the Codex driver puts `REGENT_TOKEN` back
 * with the thread's `shell_environment_policy.set`. Its `workspace-write` sandbox keeps the shell
 * off the daemon's socket (Codex spike, Q1 #1j): only a `bypassPermissions` Thread, or a command
 * the agent escalates out of the sandbox, gets here. regent leaves the sandbox closed, because an
 * open socket would also let the agent unset these variables and speak as `human`.
 *
 * This guards the user's own CLI from an agent's shell. It is not authentication (ADR-0018): a
 * process that unsets the agent variables is `human`, and the harness's permission mode is what
 * stops an agent from running one. The proof covers the shells a harness's own tools run. Gaps:
 * - A nested harness's other children, such as a pi extension's subprocesses or a Codex hook,
 *   inherit the parent's session variables unchanged.
 * - So do the shells of a harness the registry does not know, or of a package's shell tool that
 *   sets no session. Such a shell inside a Claude agent's shows only `CLAUDE_CODE_SESSION_ID`,
 *   and passes for the Claude Thread. regent's pi extension does not export its session to close
 *   this for pi: a nested pi whose shell tool sets none would then pass for the Thread.
 * - A Codex stdio MCP server gets none of the agent's variables (Codex spike, Q3 #4), so a
 *   command it runs is `human`.
 *
 * Prior art, t3code at commit 73c1866: t3code's CLI has no agent-shell guard. Its agents act only
 * through MCP tools that carry a per-session bearer token
 * (`apps/server/src/mcp/McpSessionRegistry.ts:122-221`), so a shell command is always the user.
 * Its latest main (fe0a648) reads `T3CODE_THREAD_ID`, which it puts in Codex shells with
 * `shell_environment_policy.set` as regent does `REGENT_TOKEN`, only to name the sender of a
 * `t3 workflow signal` (`apps/server/src/cli/workflow.ts:271`); it proves nothing.
 * Deviation: regent's agents can run `regent` from their shell, so the CLI reuses the adapter's
 * credentials (`agentIdentity.ts`) rather than trust the shell.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ConnectOptions } from "../client/Connection.ts";
import * as Verbs from "../client/Verbs.ts";
import { BUILT_IN_HARNESSES } from "../harness/builtIn.ts";
import type { ShellSession } from "../harness/HarnessDefinition.ts";
import { HOOK_CREDENTIAL_VARIABLE } from "../hooks/HookRuns.ts";

/** A command refused in an agent's shell, before anything reaches the daemon. */
export class AgentShellRefused extends Schema.TaggedError<AgentShellRefused>()(
  "AgentShellRefused",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** A shell's environment: the agent's and hook's variables, and the harnesses' sessions. */
export type ShellEnv = Readonly<Record<string, string | undefined>>;

export type ShellIdentity =
  | { readonly kind: "human" }
  /** The agent's speaker, which builds its credentials in Verbs (#641). */
  | { readonly kind: "agent"; readonly speaker: Verbs.AgentSpeaker }
  | { readonly kind: "hook"; readonly credential: string }
  | { readonly kind: "refused"; readonly reason: string };

const IN_AGENT_SHELL =
  "This shell belongs to a Regent Thread (REGENT_THREAD or REGENT_TOKEN is set), so Regent will not act for the human from it.";
const SHELL_SESSIONS: ReadonlyArray<ShellSession> = BUILT_IN_HARNESSES.flatMap((harness) =>
  harness.shellSession === undefined ? [] : [harness.shellSession],
);

const IN_HOOK_SHELL = `This shell belongs to a Regent hook (${HOOK_CREDENTIAL_VARIABLE} is set), so Regent acts for the hook, not the human.`;

export const shellIdentity = (env: ShellEnv): ShellIdentity => {
  const threadId = env.REGENT_THREAD ?? "";
  const token = env.REGENT_TOKEN ?? "";
  const hook = env[HOOK_CREDENTIAL_VARIABLE] ?? "";
  if (hook !== "") {
    return threadId === "" && token === ""
      ? { kind: "hook", credential: hook }
      : {
          kind: "refused",
          reason: `${IN_AGENT_SHELL} It also holds a hook's credential, which only a hook's own shell may present.`,
        };
  }
  if (threadId === "" && token === "") return { kind: "human" };
  const present = SHELL_SESSIONS.filter(({ marks }) =>
    marks.some((name) => (env[name] ?? "") !== ""),
  );
  if (present.length > 1) {
    return {
      kind: "refused",
      reason: `${IN_AGENT_SHELL} It names the sessions of two harnesses, so it belongs to one started inside another, which cannot act for the Thread.`,
    };
  }
  const session = present[0] === undefined ? "" : (env[present[0].proof] ?? "");
  if (threadId !== "" && token !== "" && session !== "") {
    return {
      kind: "agent",
      speaker: Verbs.agentSpeaker({ threadId, token, session: () => session }),
    };
  }
  return {
    kind: "refused",
    reason: `${IN_AGENT_SHELL} It cannot prove which Thread it is either. Agents send Messages with the regent_send tool.`,
  };
};

/** Why a command only the user may run is refused here, or undefined in the user's own shell. */
export const humanOnly = (env: ShellEnv, what: string): string | undefined => {
  const kind = shellIdentity(env).kind;
  if (kind === "human") return undefined;
  return `${kind === "hook" ? IN_HOOK_SHELL : IN_AGENT_SHELL} Only the human can ${what}, from their own shell.`;
};

/** Fails with `AgentShellRefused` for `reason`, such as `humanOnly`'s, and succeeds without one. */
export const refuseUnless = (reason: string | undefined): Effect.Effect<void, AgentShellRefused> =>
  reason === undefined ? Effect.void : Effect.fail(new AgentShellRefused({ reason }));

/** How this shell's CLI connects: as itself, with a hook's credential when it has one. */
export const cliConnectOptions = (env: ShellEnv): ConnectOptions => {
  const identity = shellIdentity(env);
  return identity.kind === "hook"
    ? { client: "cli", hook: { credential: identity.credential } }
    : { client: "cli" };
};

/**
 * How human-readable output names a sender, requester, or turn origin. `human` is "you" in the user's
 * shell, and "the human" in an agent's, which must not read "you" as itself. Other ids print as
 * given; `--json` keeps `human`.
 */
export const partyNamer = (env: ShellEnv): ((id: string | undefined) => string) => {
  const human = shellIdentity(env).kind === "human" ? "you" : "the human";
  return (id) => (id === "human" ? human : String(id));
};
