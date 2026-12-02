/**
 * Who the CLI speaks for (ticket #7, from #6's review). A Harness's children inherit
 * `REGENT_THREAD` and `REGENT_TOKEN`, so a `regent` run from an agent's shell must never speak
 * as `ben`: Ben speaking resets the Wake budget, and an agent could reset its own.
 *
 * - Neither variable set: Ben's own shell, so the CLI is `ben`.
 * - Both set, and the shell names its Claude session (`CLAUDE_CODE_SESSION_ID`, which Claude
 *   Code puts in its tools' env): the CLI sends as that Thread, with the credentials an Adapter
 *   would use (`agentIdentity.ts`). A nested `claude` started from the agent's shell has its own
 *   session, so the Daemon refuses it.
 * - Otherwise (a pi shell, which names no session, or one variable alone): it cannot prove which
 *   Thread it is, so it refuses rather than fall back to `ben`.
 * - A Hook's shell (ADR-0015) has the run's credential in `REGENT_HOOK_CREDENTIAL` and neither
 *   agent variable: the CLI sends the credential in its `hello`, and the Daemon takes its
 *   commands as `hook:<name>`. A shell with the credential and an agent's variables refuses, so an
 *   agent's shell cannot pass for a Hook.
 *
 * This guards Ben's own CLI from an agent's shell. It is not authentication: the socket accepts
 * anything the user's processes send.
 *
 * Prior art, t3code at commit 73c1866: t3code's CLI has no agent-shell guard. Its agents act only
 * through MCP tools that carry a per-session bearer token
 * (`apps/server/src/mcp/McpSessionRegistry.ts:122-221`), so a shell command is always the user.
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
  readonly [HOOK_CREDENTIAL_VARIABLE]?: string | undefined;
}

export type ShellIdentity =
  | { readonly kind: "ben" }
  | { readonly kind: "agent"; readonly from: AgentCredentials }
  | { readonly kind: "hook"; readonly credential: string }
  | { readonly kind: "refused"; readonly reason: string };

const IN_AGENT_SHELL =
  "This shell belongs to a regent Thread (REGENT_THREAD or REGENT_TOKEN is set), so regent will not act for the human from it.";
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
  const session = env.CLAUDE_CODE_SESSION_ID ?? "";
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
