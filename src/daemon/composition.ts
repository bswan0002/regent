/**
 * The Daemon composition: its ports in, its domain modules out, in the order the engine runs
 * them. Production passes real adapters; the test world (`test/world.ts`) passes fakes.
 */
import * as AdapterHub from "../adapters/AdapterHub.ts";
import { makeAdapterModule } from "../adapters/AdapterModule.ts";
import { attachedPiTurns } from "../adapters/pi/attachedTurns.ts";
import { makeAttachModule } from "../attach/AttachModule.ts";
import { type LayoutExecutor, makeRexLayout } from "../attach/Layout.ts";
import { makeAttentionModule } from "../attention/AttentionModule.ts";
import { configuredNotifier, type Notifier } from "../attention/notify.ts";
import { type HiddenTui, makeRexHiddenTui } from "../birth/HiddenTui.ts";
import { claudeTurns } from "../claude/turns.ts";
import type { ModuleFactory } from "../engine/Module.ts";
import { type HarnessRegistry, loadHarnessRegistry } from "../harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../headless/HeadlessModule.ts";
import { makeRequestsModule } from "../requests/RequestsModule.ts";
import { makeThreadsModule } from "../threads/ThreadsModule.ts";
import {
  makeWorkspacesModule,
  type WorkspacesModuleOptions,
} from "../workspaces/WorkspacesModule.ts";

export interface DaemonPorts {
  readonly configDir: string;
  /** The Harnesses and the Drivers that run them. */
  readonly harnesses: HarnessRegistry;
  readonly layout: LayoutExecutor;
  readonly hiddenTui: HiddenTui;
  readonly notify: Notifier;
  /** The Workspace command timeout and extra command environment. */
  readonly workspaces?: Omit<WorkspacesModuleOptions, "configDir">;
}

/** The Daemon's modules by name, in the order the engine runs them. */
export interface DaemonModuleSet {
  readonly threads: ModuleFactory;
  readonly attention: ModuleFactory;
  readonly adapter: ModuleFactory;
  readonly headless: ModuleFactory;
  readonly attach: ModuleFactory;
  readonly requests: ModuleFactory;
  readonly workspaces: ModuleFactory;
}

/**
 * Every module reads the one Harness registry. Headless delivers to Attached Threads through
 * the Adapter hub where Attach registers their Adapters, so the two share it. The Turn ledger's
 * translators for reports other than Driver events are wired here, so the Headless module
 * imports no Harness's code.
 */
export const composeDaemon = (ports: DaemonPorts): DaemonModuleSet => {
  const { configDir, harnesses } = ports;
  const adapters = AdapterHub.make();
  return {
    threads: makeThreadsModule({ configDir, harnesses }),
    attention: makeAttentionModule({ configDir, notify: ports.notify }),
    adapter: makeAdapterModule,
    headless: makeHeadlessModule({
      configDir,
      harnesses,
      hiddenTui: ports.hiddenTui,
      adapters,
      turnTranslators: [claudeTurns, attachedPiTurns],
    }),
    attach: makeAttachModule({ configDir, harnesses, layout: ports.layout, adapters }),
    requests: makeRequestsModule({ configDir, harnesses }),
    workspaces: makeWorkspacesModule({ configDir, ...ports.workspaces }),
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
];

/** The production ports: Rex, the configured notify command, and every built-in Driver. */
export const productionPorts = async (configDir: string): Promise<DaemonPorts> => ({
  configDir,
  harnesses: await loadHarnessRegistry(),
  layout: makeRexLayout(),
  hiddenTui: makeRexHiddenTui(),
  notify: configuredNotifier(configDir),
});
