/**
 * Who the CLI speaks for (ticket #7, from #6's review). A harness's children inherit
 * `REGENT_THREAD` and `REGENT_TOKEN`, so a `regent` run from an agent's shell speaks as that
 * Thread, never as `human`: the user speaking resets the Wake budget, and a Message must name its
 * real sender.
 *
 * - Neither variable set: the user's own shell, so the CLI is `human`.
 * - Both set, and the shell names its harness session (the registry's `shellSession`): the CLI
 *   sends as that Thread, with the credentials an adapter would use (`agentIdentity.ts`). A
 *   harness of the same kind started inside the agent's shell names its own session, which the
 *   daemon refuses (#234).
 * - Two harnesses' sessions: one harness started inside another's shell, such as a pi inside a
 *   Claude agent's, where pi leaves `CLAUDE_CODE_SESSION_ID` as it found it, cannot show which
 *   Thread it is either.
 * - Otherwise (no session, one variable alone, or two harnesses' sessions): it cannot show which
 *   Thread it is. It runs every command as the user's, and the daemon records each as an
 *   unidentified agent, never as `human` (#771): identity is for attribution only (ADR-0020).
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
 * The agent variables carry identity for attribution only (ADR-0020): an agent's shell runs every
 * command the user's does, recorded as its Thread. It is not authentication: a process that unsets
 * the agent variables is `human`, and the harness's permission mode is the only gate. The proof
 * covers the shells a harness's own tools run. Gaps:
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

/**
 * A command refused before anything reaches the daemon: in a hook's shell, or in an agent's
 * shell that also holds a hook's credential. Never for an agent's reach: an agent runs every command (ADR-0020).
 */
export class ShellRefused extends Schema.TaggedError<ShellRefused>()("ShellRefused", {
  reason: Schema.String,
}) {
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
  /** An agent's shell that cannot show which Thread it is (#771): runs as an unidentified agent. */
  | { readonly kind: "unidentified" }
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
  // Two harnesses' sessions: one started inside another, which cannot act for the Thread.
  if (present.length > 1) return { kind: "unidentified" };
  const session = present[0] === undefined ? "" : (env[present[0].proof] ?? "");
  if (threadId !== "" && token !== "" && session !== "") {
    return {
      kind: "agent",
      speaker: Verbs.agentSpeaker({ threadId, token, session: () => session }),
    };
  }
  return { kind: "unidentified" };
};

/**
 * Why `what` is refused in a hook's shell, or undefined elsewhere. A hook may not answer for the
 * user or lift a guardrail (ADR-0015); the user and every agent may run every command (ADR-0020).
 */
export const refusedInHookShell = (env: ShellEnv, what: string): string | undefined =>
  shellIdentity(env).kind === "hook" ? `${IN_HOOK_SHELL} A hook cannot ${what}.` : undefined;

/** Fails with `ShellRefused` for `reason`, such as `refusedInHookShell`'s, and succeeds without one. */
export const refuseUnless = (reason: string | undefined): Effect.Effect<void, ShellRefused> =>
  reason === undefined ? Effect.void : Effect.fail(new ShellRefused({ reason }));

/** How this shell's CLI connects: as itself, with a hook's credential when it has one. */
export const cliConnectOptions = (env: ShellEnv): ConnectOptions => {
  const identity = shellIdentity(env);
  return identity.kind === "hook"
    ? { client: "cli", hook: { credential: identity.credential } }
    : identity.kind === "unidentified"
      ? { client: "cli", unidentifiedAgent: true }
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
