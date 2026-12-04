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
 *   capabilities: Permission mode enforcement, the subagent tool, context re-injection, and
 *   doctor checks (t3code's are its health probes).
 * - `loadDriver` imports the Driver on demand, so the CLI, which reads the registry for names
 *   and doctor checks, never loads a Harness SDK. An entry and the helpers its facts use import
 *   no Harness SDK (`test/harnessRegistry.test.ts` checks).
 * - Every static fact about a Harness is here, as t3code's `metadata` sits beside `create`: the
 *   Driver (t3code's `create`) only starts a Headless process and talks to it, so a test fake
 *   replaces the process and nothing else.
 */
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type { Check, DoctorHost } from "../doctor/probe.ts";
import type { DeliveryVerdict as DeliveryVerdictSchema } from "../headless/decisions.ts";
import type { DriverError, HeadlessDriver } from "../headless/Driver.ts";
import type { AccountLaunch } from "./account.ts";
import type { PermissionMode } from "../threads/vocabulary.ts";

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

/** A Project as doctor's per-Project checks see it. */
export interface DoctorProject {
  readonly name: string;
  readonly root: string;
}

export interface HarnessDoctor {
  /**
   * Checks of the machine: the Harness's CLI, its Adapter's install. Never fails. The CLI's check
   * has the Harness's name as its id, and the CLI is the command of that name on PATH.
   */
  readonly checks: (host: DoctorHost) => Effect.Effect<ReadonlyArray<Check>>;
  /** Checks of each Project, reported after every machine check. */
  readonly projectChecks?: (
    host: DoctorHost,
    projects: ReadonlyArray<DoctorProject>,
  ) => ReadonlyArray<Check>;
}

/** What the native TUI needs to continue a Thread's Harness session (#1, story 45). */
export interface AttachSpec {
  readonly cwd: string;
  readonly model: string | undefined;
  readonly permissionMode: PermissionMode;
  readonly sessionRef: string;
  /**
   * The session never ran a turn: the TUI creates it under `sessionRef` (a Thread Attached
   * before its first turn, #10).
   */
  readonly newSession?: boolean;
  /** The Role's `[launch] args` (#64). The wrapper sets its `[launch] env`. */
  readonly launchArgs: ReadonlyArray<string>;
  /**
   * The running Headless process's `attachEndpoint`, which the TUI joins, for a Harness whose
   * Attach style is `shared`.
   */
  readonly endpoint?: string;
}

/** What a TUI's new session is named from (`HarnessAttach.newSessionRef`). */
export interface NewSessionSpec {
  /** A fresh UUID. */
  readonly id: string;
  /** Now, in epoch milliseconds. */
  readonly at: number;
  readonly cwd: string;
  /** The TUI's env, as far as the Daemon knows it: the Role's `[launch] env` over its own. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The Role's `[launch] args` (#64). */
  readonly launchArgs: ReadonlyArray<string>;
}

/** A command line, run as is: no shell. */
export interface CommandLine {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** Where a session's transcript is. */
export interface TranscriptSpec {
  readonly cwd: string;
  readonly sessionRef: string;
  /** The launch env, for where the Harness keeps its files (`CLAUDE_CONFIG_DIR`). */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Where a Thread's Turn ledger comes from:
 * - `driver`: the Driver's own turn events (pi Headless, Codex).
 * - `hooks`: the Adapter plugin's hooks (Claude, ADR-0007), so the same ledger serves Headless
 *   and Attached sessions. The Driver's turn events then only keep the process warm and
 *   cross-check the hooks (#1, "Turn ledger").
 */
export type TurnLedgerSource = "driver" | "hooks";

/** How the Harness's native TUI takes over a Thread (Attach). */
export interface HarnessAttach {
  /**
   * - `handoff`: the TUI takes the session over from the Headless process, which stops and
   *   hands it the Lease (Claude, pi).
   * - `shared`: the TUI joins the running Headless process as a second client (Codex,
   *   ADR-0012). Attach then starts the process if none runs, hands the TUI its
   *   `attachEndpoint`, and never stops it: no Lease handoff, and Detach is the TUI exiting.
   */
  readonly style: "handoff" | "shared";
  /**
   * The ref of a session the TUI creates when regent names it (Claude's `--session-id`, pi's
   * `--session` on a new file), so a Thread with no session yet can be Attached, and is born in
   * the TUI (#10, `regent new --attach`; #215). Undefined: the TUI cannot.
   */
  readonly newSessionRef: ((spec: NewSessionSpec) => string) | undefined;
  /** The TUI's command line, with regent's Adapter loaded. */
  readonly command: (spec: AttachSpec) => CommandLine;
}

/** What regent reads from a session's transcript, without its process. Never fail. */
export interface TranscriptReaders {
  /**
   * When the session's transcript last had a conversation entry, in epoch milliseconds, or
   * undefined when it cannot tell. Read before a resume, for the divergence check (amendment 5
   * of #1): a check that cannot read the file proves nothing.
   */
  readonly tip: (spec: TranscriptSpec) => Effect.Effect<number | undefined>;
  /**
   * Whether the session's transcript ends in the user's stop (Esc in the TUI), for a TUI that closed
   * while the Daemon was down, whose own report was lost (#13). False when it cannot tell.
   */
  readonly endedByHuman: (spec: TranscriptSpec) => Effect.Effect<boolean>;
}

/**
 * What a Harness's own record says of a delivery sent to a process that is gone (ADR-0017):
 * - `read`: the Harness read it.
 * - `unread`: the record is readable and shows it was never read.
 * - `unknown`: the record can't tell.
 * - `lost`: the record is gone, so the session is lost, which the next start replaces (#14).
 */
export type DeliveryVerdict = typeof DeliveryVerdictSchema.Type;

/** A delivery a settle asks about: sent, with the exact text regent wrote, and when. */
export interface SentDelivery {
  readonly deliveryId: string;
  readonly text: string;
  /** In epoch milliseconds. */
  readonly sentAt: number;
}

export interface EvidenceSpec extends TranscriptSpec {
  /** How the Thread ran when the deliveries were sent. */
  readonly mode: "headless" | "attached";
  /** The Role's `[launch] args`, for a reader that starts the Harness as its Driver does. */
  readonly launchArgs: ReadonlyArray<string>;
  readonly deliveries: ReadonlyArray<SentDelivery>;
}

/**
 * Reads the Harness's record for a verdict on each delivery; one it leaves out is `unknown`. It
 * fails only when the record can't be reached now and may be later; the settle retries it.
 */
export type EvidenceReader = (
  spec: EvidenceSpec,
) => Effect.Effect<Readonly<Record<string, DeliveryVerdict>>, DriverError>;

/**
 * The environment variables a Harness sets in the shells its own tools run for the model, naming
 * its session (#234, `../cli/shellIdentity.ts`). The Harness overwrites any value it inherited,
 * so a Harness started inside another's shell names its own session.
 */
export interface ShellSession {
  /** The variable whose value is the Thread's session ref, which the Daemon checks. */
  readonly proof: string;
  /** Variables whose presence shows the Harness, `proof` among them. */
  readonly marks: ReadonlyArray<string>;
}

export interface HarnessDefinition {
  readonly name: HarnessName;
  /** Builds the Headless Driver, which runs the Harness's Headless processes. */
  readonly loadDriver: () => Promise<HeadlessDriver>;
  readonly turnLedger: TurnLedgerSource;
  /** How the native TUI Attaches. Undefined: regent cannot Attach the Harness yet. */
  readonly attach: HarnessAttach | undefined;
  /** Undefined: regent cannot read the Harness's transcripts. */
  readonly transcript: TranscriptReaders | undefined;
  /**
   * Settles the deliveries a process that is gone was sent (ADR-0017). Undefined: every verdict
   * is `unknown`.
   */
  readonly evidence: EvidenceReader | undefined;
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
  /** Undefined: its shells name no session, so `regent` there cannot act for the Thread. */
  readonly shellSession: ShellSession | undefined;
  /**
   * The Schema of a Role's `[launch]` table for this Harness (`./roleLaunch.ts`): it refuses
   * args that collide with regent's own flags, or that a launch of this Harness cannot carry.
   */
  readonly roleLaunch: Schema.Codec<unknown, unknown>;
  /**
   * The Account a launch bills its turns to (`./account.ts`, #418): Threads with one key share a
   * usage limit, so a limit on one pauses them all.
   */
  readonly account: (launch: AccountLaunch) => string;
  readonly doctor: HarnessDoctor;
}
