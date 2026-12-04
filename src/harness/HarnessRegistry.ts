/**
 * The registry the daemon's modules read (ADR-0010): the harness definitions it knows and the
 * drivers it runs them with. The production daemon loads every built-in driver; tests build one
 * with fake drivers, or add a definition of their own.
 */
import type { HeadlessDriver } from "../headless/Driver.ts";
import { BUILT_IN_HARNESSES } from "./builtIn.ts";
import type { HarnessDefinition, HarnessName } from "./HarnessDefinition.ts";

export interface HarnessRegistry {
  /** In order. The first is the default harness for a new Thread. */
  readonly definitions: ReadonlyArray<HarnessDefinition>;
  readonly names: ReadonlyArray<HarnessName>;
  readonly default: HarnessDefinition;
  readonly get: (name: HarnessName) => HarnessDefinition | undefined;
  /** The headless driver, or undefined when regent cannot run the harness. */
  readonly driver: (name: HarnessName) => HeadlessDriver | undefined;
  /** The definition and its driver, or undefined when regent cannot run the harness. */
  readonly runnable: (
    name: HarnessName,
  ) => { readonly definition: HarnessDefinition; readonly driver: HeadlessDriver } | undefined;
}

/** The error for a harness name the registry does not hold, listing the ones it does. */
export const unknownHarness = (name: string, names: ReadonlyArray<HarnessName>): string =>
  `Unknown harness "${name}". Regent knows: ${names.join(", ")}.`;

/**
 * A registry of `definitions` (the built-in ones by default) that runs only `drivers`. A
 * harness with no driver here can have Threads, but regent cannot run them.
 */
export const makeHarnessRegistry = (
  options: {
    readonly definitions?: ReadonlyArray<HarnessDefinition>;
    readonly drivers?: Readonly<Record<HarnessName, HeadlessDriver>>;
  } = {},
): HarnessRegistry => {
  const definitions = options.definitions ?? BUILT_IN_HARNESSES;
  const first = definitions[0];
  if (first === undefined) throw new Error("A harness registry needs at least one harness.");
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));
  if (byName.size !== definitions.length) throw new Error("Harness names must be unique.");
  const drivers = new Map(Object.entries(options.drivers ?? {}));
  return {
    definitions,
    names: definitions.map((definition) => definition.name),
    default: first,
    get: (name) => byName.get(name),
    driver: (name) => (byName.has(name) ? drivers.get(name) : undefined),
    runnable: (name) => {
      const definition = byName.get(name);
      const driver = drivers.get(name);
      return definition === undefined || driver === undefined ? undefined : { definition, driver };
    },
  };
};

/** The production registry: every built-in harness, with its real driver. */
export const loadHarnessRegistry = async (
  definitions: ReadonlyArray<HarnessDefinition> = BUILT_IN_HARNESSES,
): Promise<HarnessRegistry> => {
  const drivers = await Promise.all(
    definitions.map(async (definition) => [definition.name, await definition.loadDriver()]),
  );
  return makeHarnessRegistry({ definitions, drivers: Object.fromEntries(drivers) });
};
