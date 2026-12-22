/**
 * What the CLI takes from its host. `bin/regent.ts` fills it from the real process; tests fill it
 * from a world's in-process daemon, so a command runs without spawning regent (#294), as t3code's
 * CLI tests run `Command.runWith` (`apps/server/src/cli/doctor.test.ts`).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { type LayoutExecutor, makeRexLayout } from "../attach/Layout.ts";
import { hostRexSearch, rexCommand } from "../attach/rexInstall.ts";
import { connectOrStart, type DaemonLauncher } from "../client/ensureDaemon.ts";
import type { FollowState } from "./follow.ts";
import * as HostProcess from "../HostProcess.ts";
import { defaultStateDir, type StatePaths, statePaths } from "../paths.ts";
import {
  cliConnectOptions,
  refusedInHookShell,
  refuseUnless,
  type ShellEnv,
} from "./shellIdentity.ts";

export interface CliHostShape {
  readonly env: ShellEnv;
  readonly cwd: string;
  /** The daemon's state directory, from the environment as `defaultStateDir` reads it. */
  readonly paths: StatePaths;
  /** Starts a daemon when a command finds none running, and stops one `restart` replaces. */
  readonly launcher: DaemonLauncher;
  /** Stdin and stdout are both a terminal, so a command may ask the user questions. */
  readonly interactive: boolean;
  /**
   * Succeeds once stdout can take no more output, such as a pipe whose reader closed it. A pipe
   * says so only when written to. A command that runs until stopped, `list --watch`, ends here.
   */
  readonly stdoutClosed: Effect.Effect<void>;
  /** Hosted output for long-running subscriptions, and the position an
   * independent CLI resumes from when its hosting Daemon goes away. */
  readonly writeLine?: (line: string | undefined, state?: FollowState) => Effect.Effect<void>;
  readonly resume?: FollowState;
  /**
   * Rex, for what only it knows: whether a block an attached Thread's TUI runs in is open, and
   * whether it is new enough to say (#755).
   */
  readonly rex: Pick<LayoutExecutor, "blockOpen" | "supported">;
}

export class CliHost extends Context.Service<CliHost, CliHostShape>()("regent/cli/CliHost") {}

/**
 * `stdoutClosed` defaults to never: a test's console never closes. `rex` defaults to the one
 * `env` finds as the daemon does (`rexCommand`): a Rex action's PATH has none (#534, #556).
 */
export const make = (
  host: Omit<CliHostShape, "paths" | "interactive" | "stdoutClosed" | "rex"> & {
    readonly interactive?: boolean;
    readonly stdoutClosed?: Effect.Effect<void>;
    readonly rex?: CliHostShape["rex"];
  },
): CliHostShape => ({
  ...host,
  interactive: host.interactive ?? false,
  stdoutClosed: host.stdoutClosed ?? Effect.never,
  rex: host.rex ?? {
    blockOpen: Effect.fn("CliHost.rex.blockOpen")(function* (block) {
      return yield* (yield* hostRex(host.env, host.cwd)).blockOpen(block);
    }),
    supported: Effect.flatMap(hostRex(host.env, host.cwd), (rex) => rex.supported),
  },
  paths: statePaths(defaultStateDir(host.env)),
});

/** The Rex the daemon would find from `env` (`rexCommand`). */
const hostRex = (env: CliHostShape["env"], cwd: string) =>
  Effect.map(HostProcess.Platform, (platform) =>
    makeRexLayout({ rex: rexCommand(hostRexSearch(env, platform)), host: { env, cwd } }),
  );

/** Fails with `ShellRefused` in a hook's shell, saying a hook cannot do `what` (ADR-0015). */
export const refuseInHookShell = (what: string) =>
  CliHost.use(({ env }) => refuseUnless(refusedInHookShell(env, what)));

/**
 * This shell's connection to the daemon, as itself or its hook, starting the daemon if none runs.
 * A hook's only connects: its daemon must already run (`connectOrStart`).
 */
export const daemonClient = CliHost.use((host) =>
  connectOrStart(
    host.paths,
    {
      ...cliConnectOptions(host.env),
      singleStream: host.writeLine !== undefined,
    },
    host.launcher,
  ),
);
