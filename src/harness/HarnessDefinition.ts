/**
 * The harness registry (ADR-0010): one `HarnessDefinition` per harness, in a built-in list
 * (`./builtIn.ts`), and the registry the daemon's modules read instead of branching on a
 * harness name. Only the per-harness adapters, which run inside their harness, still name one.
 *
 * Follows t3code's `BUILT_IN_DRIVERS` (`apps/server/src/provider/builtInDrivers.ts`) and its
 * `ProviderDriver` (`packages/provider-core/src/server/driver.ts:132-143`, commit 73c1866): a
 * static list of entries keyed by kind, each with a config Schema and a factory for what runs.
 * Deviations:
 * - An entry describes a harness, not a configurable provider instance: there is one instance
 *   per harness, so there is no `create(instanceId, config)`, no instance environment, and no
 *   multiple-instance metadata.
 * - The entry also holds what t3code derives at run time from the provider's snapshot and
 *   capabilities: Permission mode enforcement, the subagent tool, context re-injection, and
 *   doctor checks (t3code's are its health probes).
 * - `loadDriver` imports the driver on demand, so the CLI, which reads the registry for names
 *   and doctor checks, never loads a harness SDK. An entry and the helpers its facts use import
 *   no harness SDK (`test/harnessRegistry.test.ts` checks).
 * - Every static fact about a harness is here, as t3code's `metadata` sits beside `create`: the
 *   driver (t3code's `create`) only starts a headless process and talks to it, so a test fake
 *   replaces the process and nothing else.
 */
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type { Check, DoctorHost } from "../doctor/probe.ts";
import type { DeliveryVerdict as DeliveryVerdictSchema } from "../headless/decisions.ts";
import type { DriverError, HeadlessDriver } from "../headless/Driver.ts";
import type { AccountLaunch } from "./account.ts";
import type { NativeHistoryReader } from "./history.ts";
import type { PermissionMode } from "../threads/vocabulary.ts";

/**
 * A harness's registry key: what Thread records, config, the CLI, and the protocol call it. A
 * plain string, not a closed set: what is valid is whatever the registry holds.
 */
export type HarnessName = string;

/**
 * How a harness puts regent's context back after compaction or `/clear`:
 * - `hook`: a harness hook returns it (Claude's `SessionStart` with source `compact` or `clear`).
 * - `adapter`: the adapter inside the harness injects it (pi's extension).
 * - `driver`: the driver sends it with the next turn (Codex's `additionalContext`).
 */
export type ContextReinjection = "hook" | "adapter" | "driver";

/**
 * How a role's standing instructions reach the Thread:
 * - `session`: the driver puts them beside regent's own in the session's instructions
 *   (`StartSpec.roleInstructions`), so any first turn has them, the user's from a shared TUI
 *   included (#844). A role edited while the process runs reaches it at its next launch (Codex).
 * - `live`: as `session`, and before each delivery the driver puts a role edited since in the
 *   running session (`HeadlessProcess.setRoleInstructions`, #848), so the session always holds the
 *   role as it is now (OpenCode).
 * - `prompt`: the first prompt carries them: a headless Message's, or, through the harness's
 *   hook, the first turn of an attached TUI, typed or a Message (`Inbox.joinPrompt`, #842, #847).
 */
export type RoleInstructions = "session" | "live" | "prompt";

/** The session's own instructions hold the role, so no prompt needs to carry it (#844). */
export const sessionHoldsRole = (roleInstructions: RoleInstructions | undefined): boolean =>
  roleInstructions === "session" || roleInstructions === "live";

/** A project as doctor's per-project checks see it. */
export interface DoctorProject {
  readonly name: string;
  readonly root: string;
}

export interface HarnessDoctor {
  /**
   * Checks of the machine: the harness's CLI, its adapter's install. Never fails. The CLI's check
   * has the harness's name as its id, and the CLI is the command of that name on PATH.
   */
  readonly checks: (host: DoctorHost) => Effect.Effect<ReadonlyArray<Check>>;
  /** Checks of each project, reported after every machine check. */
  readonly projectChecks?: (
    host: DoctorHost,
    projects: ReadonlyArray<DoctorProject>,
  ) => ReadonlyArray<Check>;
}

/** What the native TUI needs to continue a Thread's harness session (#1, story 45). */
export interface AttachSpec {
  readonly cwd: string;
  readonly model: string | undefined;
  /** The Thread's effort (#808), in the harness's own words. Undefined: the harness's default. */
  readonly effort?: string | undefined;
  readonly permissionMode: PermissionMode;
  readonly sessionRef: string;
  /**
   * The TUI creates the session under `sessionRef` rather than resuming it: the session has no
   * turn and the harness does not hold it yet (a Thread attached before its first turn, #10).
   */
  readonly newSession?: boolean;
  /** The role's `[launch] args` (#64). The wrapper sets its `[launch] env`. */
  readonly launchArgs: ReadonlyArray<string>;
  /**
   * The running headless process's `attachEndpoint`, which the TUI joins, for a harness whose
   * attach style is `shared`.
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
  /** The TUI's env, as far as the daemon knows it: the role's `[launch] env` over its own. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The role's `[launch] args` (#64). */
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
  /** The launch env, for where the harness keeps its files (`CLAUDE_CONFIG_DIR`). */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Where a Thread's Turn ledger comes from:
 * - `driver`: the driver's own turn events (pi headless, Codex).
 * - `hooks`: the adapter plugin's hooks (Claude, ADR-0007), so the same ledger serves headless
 *   and attached sessions. The driver's turn events then only keep the process warm and
 *   cross-check the hooks (#1, "Turn ledger").
 */
export type TurnLedgerSource = "driver" | "hooks";

/** How the harness's native TUI takes over a Thread (attach). */
export interface HarnessAttach {
  /**
   * - `handoff`: the TUI takes the session over from the headless process, which stops and
   *   hands it the lease (Claude, pi).
   * - `shared`: the TUI joins the running headless process as a second client (Codex,
   *   ADR-0012). Attach then starts the process if none runs, hands the TUI its
   *   `attachEndpoint`, and never stops it: no lease handoff, and detach is the TUI exiting.
   */
  readonly style: "handoff" | "shared";
  /**
   * The ref of a session the TUI creates when regent names it (Claude's `--session-id`, pi's
   * `--session` on a new file), so a Thread with no session yet can be attached, and is born in
   * the TUI (#10, `regent create --attach`; #215). Undefined: the TUI cannot.
   */
  readonly newSessionRef: ((spec: NewSessionSpec) => string) | undefined;
  /**
   * Whether the harness already holds the session, so the TUI resumes it rather than creating it,
   * though it has no turn yet (#744). Undefined: a session with no turn does not exist yet.
   */
  readonly sessionExists?: (spec: TranscriptSpec) => Effect.Effect<boolean>;
  /** The TUI's command line, with regent's adapter loaded. */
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
   * while the daemon was down, whose own report was lost (#13). False when it cannot tell.
   */
  readonly endedByHuman: (spec: TranscriptSpec) => Effect.Effect<boolean>;
  /**
   * How the turn `promptId` ended, if the transcript shows it did, for an attached TUI whose own
   * report of the end found no daemon (#560). Undefined while it runs, or when it can't tell.
   * Absent: the harness's TUI reports every turn's end to regent itself.
   */
  readonly endedTurn?: (
    spec: TranscriptSpec,
    promptId: string,
  ) => Effect.Effect<TranscriptTurnEnd | undefined>;
}

/** A turn's end read from its transcript (`TranscriptReaders.endedTurn`). */
export interface TranscriptTurnEnd {
  /** The turn's last text, its Reply. */
  readonly finalText?: string;
  /** The deliveries the turn took in while it ran. */
  readonly read: ReadonlyArray<string>;
  /** Whether the user typed the turn's prompt, if the transcript says. */
  readonly typedByHuman?: boolean;
}

/**
 * What a harness's own record says of a delivery sent to a process that is gone (ADR-0017):
 * - `read`: the harness read it.
 * - `unread`: the record is readable and shows it was never read.
 * - `unknown`: the record can't tell.
 * - `lost`: the record is gone, so the session is lost, which the next start replaces (#14).
 */
export type DeliveryVerdict = typeof DeliveryVerdictSchema.Type;

/** A verdict, with the harness's id for the prompt where the record gives one (#900). */
export type DeliveryFinding =
  | DeliveryVerdict
  | { readonly verdict: "read"; readonly inputId: string };

/** A delivery a settle asks about: sent, with the exact text regent wrote, and when. */
export interface SentDelivery {
  readonly deliveryId: string;
  readonly text: string;
  /** In epoch milliseconds. */
  readonly sentAt: number;
  /** The harness's id for its prompt, when the Driver saw the harness take it (#900). */
  readonly inputId?: string;
  /** Where its record stood just before the send (`HarnessDefinition.sendCheckpoint`, #909). */
  readonly checkpoint?: string;
}

export interface EvidenceSpec extends TranscriptSpec {
  /** How the Thread ran when the deliveries were sent. */
  readonly mode: "headless" | "attached";
  /**
   * The attached TUI still runs (#560): a delivery it holds queued, not yet shown, is in hand and
   * runs next, so it reads as `read`. Once a TUI has exited, its queue is gone with it.
   */
  readonly live?: boolean;
  /** The role's `[launch] args`, for a reader that starts the harness as its driver does. */
  readonly launchArgs: ReadonlyArray<string>;
  readonly deliveries: ReadonlyArray<SentDelivery>;
}

/**
 * Reads the harness's record for a verdict on each delivery; one it leaves out is `unknown`. It
 * fails only when the record can't be reached now and may be later; the settle retries it.
 */
export type EvidenceReader = (
  spec: EvidenceSpec,
) => Effect.Effect<Readonly<Record<string, DeliveryFinding>>, DriverError>;

/** Where a Thread's harness runs, for the skills it has there. */
export interface SkillSpec {
  readonly cwd: string;
  /** The launch env, for where the harness keeps its files. */
  readonly env: Readonly<Record<string, string>>;
  /** The role's `[launch] args`, which can add or drop skills. */
  readonly launchArgs: ReadonlyArray<string>;
}

/** A skill a session of the harness has. */
export interface HarnessSkill {
  /** The harness's own name for it, which a prompt uses. */
  readonly name: string;
  readonly description?: string;
  /** Its file. Only where the harness has several skills of this name. */
  readonly path?: string;
}

/** Asks the harness for its skills, on a process of its own and without a turn (`./skills.ts`). */
export type SkillReader = (
  spec: SkillSpec,
) => Effect.Effect<ReadonlyArray<HarnessSkill>, DriverError>;

/**
 * The environment variables a harness sets in the shells its own tools run for the model, naming
 * its session (#234, `../cli/shellIdentity.ts`). The harness overwrites any value it inherited,
 * so a harness started inside another's shell names its own session.
 */
export interface ShellSession {
  /** The variable whose value is the Thread's session ref, which the daemon checks. */
  readonly proof: string;
  /** Variables whose presence shows the harness, `proof` among them. */
  readonly marks: ReadonlyArray<string>;
}

/**
 * How a harness takes a Thread's effort (#808): which levels it accepts, and which of a role's
 * `[launch]` args would set effort a second way. The driver maps a headless launch's effort
 * (`StartSpec.effort`), and `attach.command` an attached TUI's (`AttachSpec.effort`). regent has
 * no shared scale: each harness's levels are its own words.
 */
export interface HarnessEffort {
  /**
   * The levels it takes, checked at creation and by `regent set`. Undefined: any word passes
   * through unchecked, for a harness whose levels differ by model (Codex).
   */
  readonly levels: ReadonlyArray<string> | undefined;
  /** The `[launch] args` flags that set effort too: a role that passes one is refused on a Thread with an effort. */
  readonly launchFlags: ReadonlyArray<string>;
  /**
   * Environment an attached TUI's launch sets for the effort, written over the role's
   * `[launch] env` (Claude's `CLAUDE_CODE_EFFORT_LEVEL`). Absent: the attach command carries it.
   */
  readonly attachEnv?: (effort: string) => Readonly<Record<string, string>>;
}

export interface HarnessDefinition {
  readonly name: HarnessName;
  readonly effort: HarnessEffort;
  /** Builds the headless driver, which runs the harness's headless processes. */
  readonly loadDriver: () => Promise<HeadlessDriver>;
  readonly turnLedger: TurnLedgerSource;
  /** How the native TUI attaches. Undefined: regent cannot attach the harness yet. */
  readonly attach: HarnessAttach | undefined;
  /** The native conversation for Chat, without starting or resuming a process. */
  readonly history: NativeHistoryReader | undefined;
  /** Read before a resume or to recover a lost turn report. */
  readonly transcript: TranscriptReaders | undefined;
  /**
   * Settles the deliveries a process that is gone was sent (ADR-0017). Undefined: every verdict
   * is `unknown`.
   */
  readonly evidence: EvidenceReader | undefined;
  /**
   * Where the attached session's record stands just before regent sends it a delivery (#909), as
   * an opaque string the evidence reader gets back with the delivery. Undefined, or a checkpoint
   * of undefined: the reader reads the whole record.
   */
  readonly sendCheckpoint:
    | ((spec: TranscriptSpec) => Effect.Effect<string | undefined>)
    | undefined;
  /** The skills a session in a workspace has (#903). Undefined: regent cannot list them. */
  readonly skills: SkillReader | undefined;
  /**
   * Whether the harness enforces permission modes. One that does not only records the mode, so
   * changing it restarts nothing.
   */
  readonly enforcesPermissionModes: boolean;
  /**
   * Whether regent can steer and interrupt a running turn while the Thread is attached: through
   * the adapter (pi), or through the process the TUI shares (Codex, ADR-0012). Otherwise steers
   * and interrupts to an attached Thread are queued.
   */
  readonly steersWhileAttached: boolean;
  /**
   * The harness's own subagent tool (Claude's `Agent`), which the create guidance contrasts
   * with `regent_create`. "Subagent" is the harness's term, not a regent child. Undefined: it
   * has none.
   */
  readonly subagentTool: string | undefined;
  readonly contextReinjection: ContextReinjection;
  readonly roleInstructions: RoleInstructions;
  /** Undefined: its shells name no session, so `regent` there cannot act for the Thread. */
  readonly shellSession: ShellSession | undefined;
  /**
   * The Schema of a role's `[launch]` table for this harness (`./roleLaunch.ts`): it refuses
   * args that collide with regent's own flags, or that a launch of this harness cannot carry.
   */
  readonly roleLaunch: Schema.Codec<unknown, unknown>;
  /**
   * The account a launch bills its turns to (`./account.ts`, #418): Threads with one key share a
   * usage limit, so a limit on one pauses them all.
   */
  readonly account: (launch: AccountLaunch) => string;
  readonly doctor: HarnessDoctor;
}
