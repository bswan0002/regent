/**
 * The daemon composition: its ports in, its domain modules out, in the order the engine runs
 * them. Production passes real adapters; the test world (`test/world.ts`) passes fakes.
 */
import * as AdapterHub from "../adapters/AdapterHub.ts";
import { makeAdapterModule } from "../adapters/AdapterModule.ts";
import { attachedPiTurns } from "../adapters/pi/attachedTurns.ts";
import { makeAttachModule } from "../attach/AttachModule.ts";
import { type LayoutExecutor, makeRexLayout } from "../attach/Layout.ts";
import { attentionModule } from "../attention/AttentionModule.ts";
import { claudeTurns } from "../claude/turns.ts";
import type { ModuleFactory } from "../engine/Module.ts";
import { type HarnessRegistry, loadHarnessRegistry } from "../harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../headless/HeadlessModule.ts";
import { type HookRunner, processHookRunner } from "../hooks/HookRunner.ts";
import { makeHooksModule } from "../hooks/HooksModule.ts";
import { makeProjectsModule } from "../projects/ProjectsModule.ts";
import { type GitHubReader, ghReader } from "../pullRequests/github.ts";
import { makePullRequestsModule } from "../pullRequests/PullRequestsModule.ts";
import { makeRequestsModule } from "../requests/RequestsModule.ts";
import { makeThreadsModule } from "../threads/ThreadsModule.ts";
import { makeProcessWaitRunner, type WaitRunner } from "../waits/WaitRunner.ts";
import { makeWaitsModule } from "../waits/WaitsModule.ts";
import { testRunnerPid } from "./runnerWatch.ts";
import {
  makeWorkspacesModule,
  type WorkspacesModuleOptions,
} from "../workspaces/WorkspacesModule.ts";

export interface DaemonPorts {
  readonly configDir: string;
  /** The harnesses and the drivers that run them. */
  readonly harnesses: HarnessRegistry;
  readonly layout: LayoutExecutor;
  /** Runs hook commands (ADR-0015). */
  readonly hooks: HookRunner;
  /** Runs the commands Threads wait on (#710). */
  readonly waits: WaitRunner;
  /** The workspace command timeout and extra command environment. */
  readonly workspaces?: Omit<WorkspacesModuleOptions, "configDir">;
  /** Where pull request badges read GitHub (#792). Without it, the Daemon reads nothing there. */
  readonly github?: GitHubReader;
}

/** The daemon's modules by name, in the order the engine runs them. */
export interface DaemonModuleSet {
  readonly threads: ModuleFactory;
  readonly attention: ModuleFactory;
  readonly adapter: ModuleFactory;
  readonly headless: ModuleFactory;
  readonly attach: ModuleFactory;
  readonly requests: ModuleFactory;
  readonly workspaces: ModuleFactory;
  readonly hooks: ModuleFactory;
  readonly waits: ModuleFactory;
  readonly projects: ModuleFactory;
  readonly pullRequests: ModuleFactory;
}

/**
 * Every module reads the one harness registry. Headless delivers to attached Threads through
 * the adapter hub where attach registers their adapters, so the two share it. The Turn ledger's
 * translators for reports other than driver events are wired here, so the headless module
 * imports no harness's code.
 */
export const composeDaemon = (ports: DaemonPorts): DaemonModuleSet => {
  const { configDir, harnesses } = ports;
  const adapters = AdapterHub.make();
  return {
    threads: makeThreadsModule({ configDir, harnesses }),
    attention: attentionModule,
    adapter: makeAdapterModule,
    headless: makeHeadlessModule({
      configDir,
      harnesses,
      adapters,
      turnTranslators: [claudeTurns, attachedPiTurns],
    }),
    attach: makeAttachModule({ configDir, harnesses, layout: ports.layout, adapters }),
    requests: makeRequestsModule({ configDir, harnesses }),
    workspaces: makeWorkspacesModule({ configDir, ...ports.workspaces }),
    hooks: makeHooksModule({ configDir, runner: ports.hooks }),
    waits: makeWaitsModule({ configDir, harnesses, runner: ports.waits }),
    projects: makeProjectsModule({ configDir }),
    pullRequests: makePullRequestsModule(
      ports.github === undefined ? {} : { reader: ports.github },
    ),
  };
};

/** The set as the list `DaemonModules` takes. */
export const moduleList = (set: DaemonModuleSet): ReadonlyArray<ModuleFactory> => [
  set.threads,
  set.attention,
  set.adapter,
  set.headless,
  set.attach,
  set.requests,
  set.workspaces,
  set.hooks,
  set.waits,
  set.projects,
  set.pullRequests,
];

/**
 * The production ports: Rex, real hook and wait processes, `gh`, and every built-in driver. A test
 * Daemon, one a test run starts (`runnerWatch.ts`), leaves the person's Rex apps showing what they
 * show (#535) and reads no GitHub.
 */
export const productionPorts = async (configDir: string): Promise<DaemonPorts> => ({
  configDir,
  harnesses: await loadHarnessRegistry(),
  layout: makeRexLayout({ apps: testRunnerPid(process.env) === undefined }),
  hooks: processHookRunner,
  waits: makeProcessWaitRunner(),
  // A test Daemon never reads GitHub: its tests give it a fake `gh` instead.
  ...(testRunnerPid(process.env) === undefined ? { github: ghReader() } : {}),
});
