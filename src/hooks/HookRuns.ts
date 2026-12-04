/**
 * Hook credentials (ADR-0015, "A hook is its own principal"). Each hook run gets a random token in
 * {@link HOOK_CREDENTIAL_VARIABLE}, valid only while the run lasts. A `regent` the hook runs sends
 * it in its `hello`, and the daemon then takes that connection's commands as `hook:<name>`, at
 * the run's causation depth.
 *
 * Kept in memory: a run outlives no daemon, since a daemon that restarts replays the hook with a
 * new token.
 *
 * Prior art: t3code binds each MCP session to a hashed per-session bearer token
 * (`apps/server/src/mcp/McpSessionRegistry.ts:122-221`, commit 73c1866); this is the same idea for
 * a process regent starts. Worktrunk's hooks run as the user, so it has no counterpart.
 */
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { HookPrincipal } from "../engine/Module.ts";

/**
 * Neither `REGENT_THREAD` nor `REGENT_TOKEN`, so an agent's shell, which has those, never reads as
 * a hook's, and the daemon drops it from its own env (`../env.ts`), so no launch inherits it.
 */
export const HOOK_CREDENTIAL_VARIABLE = "REGENT_HOOK_CREDENTIAL";

/**
 * The effect that runs one hook. An attach or archive of its Thread spares it, so a `pre-start`,
 * which runs on the Thread's own queue, finishes.
 */
export const HOOK_RUN_EFFECT = "hook.run";

export interface HookRunsRegistry {
  /** A token for `principal`, revoked when the scope closes. */
  readonly issue: (principal: HookPrincipal) => Effect.Effect<string, never, Scope.Scope>;
  /** The principal a live run's token stands for, or undefined. */
  readonly authenticate: (token: string) => HookPrincipal | undefined;
}

export class HookRuns extends Context.Service<HookRuns, HookRunsRegistry>()(
  "regent/hooks/HookRuns",
) {}

export const makeHookRuns = (): HookRunsRegistry => {
  const live = new Map<string, HookPrincipal>();
  return {
    issue: (principal) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const token = `${SecureRandom.uuidV4Unsafe()}${SecureRandom.uuidV4Unsafe()}`.replaceAll(
            "-",
            "",
          );
          live.set(token, principal);
          return token;
        }),
        (token) => Effect.sync(() => live.delete(token)),
      ),
    authenticate: (token) => live.get(token),
  };
};
