/**
 * The Harness registry (ADR-0010): one `HarnessDefinition` per Harness, in a built-in list
 * (`./builtIn.ts`), and the registry the Daemon's modules read instead of branching on a
 * Harness name. Only the per-Harness Adapters, which run inside their Harness, still name one.
 *
 * Follows t3code's `BUILT_IN_DRIVERS` (`apps/server/src/provider/builtInDrivers.ts`) and its
 * `ProviderDriver` (`packages/provider-core/src/server/driver.ts:132-143`, commit 73c1866): a
 * static list of entries keyed by kind, each with a config Schema and a factory for what runs.
 * Deviations:
 * - An entry describes a Harness, not a configurable provider instance: there is one instance
 *   per Harness, so there is no `create(instanceId, config)`, no instance environment, and no
 *   multiple-instance metadata.
 * - The entry also holds what t3code derives at run time from the provider's snapshot and
 *   capabilities: `born` modes, Permission mode enforcement, the subagent tool, context
 *   re-injection, and doctor checks (t3code's are its health probes).
 * - `loadDriver` imports the Driver on demand, so the CLI, which reads the registry for names
 *   and doctor checks, never loads a Harness SDK.
 */
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Check, DoctorHost } from "../doctor/probe.ts";
import type { HeadlessDriver } from "../headless/Driver.ts";
import type { Born } from "../threads/vocabulary.ts";

/**
 * A Harness's registry key: what Thread records, config, the CLI, and the protocol call it. A
 * plain string, not a closed set: what is valid is whatever the registry holds.
 */
export type HarnessName = string;

/**
 * How a Harness puts regent's context back after compaction or `/clear`:
 * - `hook`: a Harness hook returns it (Claude's `SessionStart` with source `compact` or `clear`).
 * - `adapter`: the Adapter inside the Harness injects it (pi's extension).
 * - `driver`: the Driver sends it with the next turn (Codex's `additionalContext`).
 */
export type ContextReinjection = "hook" | "adapter" | "driver";

/**
 * The Role `[launch]` table every Harness accepts so far (#44, "Roles"): extra command-line
 * arguments and environment for the Harness's process. A Harness with more settings (Codex's
 * `-c` overrides) gives its own Schema.
 */
export const RoleLaunch = Schema.Struct({
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

/** A Project as doctor's per-Project checks see it. */
export interface DoctorProject {
  readonly name: string;
  readonly root: string;
}

export interface HarnessDoctor {
  /** Checks of the machine: the Harness's CLI, its Adapter's install. Never fails. */
  readonly checks: (host: DoctorHost) => Effect.Effect<ReadonlyArray<Check>>;
  /** Checks of each Project, reported after every machine check. */
  readonly projectChecks?: (
    host: DoctorHost,
    projects: ReadonlyArray<DoctorProject>,
  ) => ReadonlyArray<Check>;
}

export interface HarnessDefinition {
  readonly name: HarnessName;
  /** Builds the Headless Driver, which also launches the Harness Attached. */
  readonly loadDriver: () => Promise<HeadlessDriver>;
  /** The `born` modes a Thread may choose, and the one it gets when it chooses none. */
  readonly born: { readonly supported: ReadonlyArray<Born>; readonly default: Born };
  /**
   * Whether the Harness enforces Permission modes. One that does not only records the mode, so
   * changing it restarts nothing.
   */
  readonly enforcesPermissionModes: boolean;
  /**
   * Whether regent can steer and interrupt a running turn while the Thread is Attached: through
   * the Adapter (pi), or through the process the TUI shares (Codex, ADR-0012). Otherwise steers
   * and interrupts to an Attached Thread are queued.
   */
  readonly steersWhileAttached: boolean;
  /**
   * The Harness's own subagent tool (Claude's `Agent`), which the Delegate guidance contrasts
   * with regent's Delegate. "Subagent" is the Harness's term, not a regent Child. Undefined: it
   * has none.
   */
  readonly subagentTool: string | undefined;
  readonly contextReinjection: ContextReinjection;
  /** The Schema of a Role's `[launch]` table for this Harness. */
  readonly roleLaunch: Schema.Codec<unknown, unknown>;
  readonly doctor: HarnessDoctor;
}
