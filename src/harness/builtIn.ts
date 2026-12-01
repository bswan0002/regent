/**
 * Every Harness regent supports, as t3code's `BUILT_IN_DRIVERS` (ADR-0010). Adding one is an
 * entry here plus its Driver, Adapter, and doctor checks. The first is the default Harness.
 */
import * as Schema from "effect/Schema";
import { CLAUDE_HARNESS } from "../claude/harness.ts";
import { CODEX_HARNESS } from "../codex/harness.ts";
import { PI_HARNESS } from "../pi/harness.ts";
import type { HarnessDefinition } from "./HarnessDefinition.ts";

export const BUILT_IN_HARNESSES: ReadonlyArray<HarnessDefinition> = [
  CLAUDE_HARNESS,
  PI_HARNESS,
  CODEX_HARNESS,
];

export const BUILT_IN_HARNESS_NAMES: ReadonlyArray<string> = BUILT_IN_HARNESSES.map(
  (harness) => harness.name,
);

/**
 * A built-in Harness's name, for config files and CLI flags: their readers run without a
 * Daemon, so they check against the built-in list. The Daemon checks against its own registry.
 */
export const BuiltInHarnessName = Schema.String.check(
  Schema.makeFilter(
    (name: string) =>
      BUILT_IN_HARNESS_NAMES.includes(name) ||
      `Expected a Harness regent knows (${BUILT_IN_HARNESS_NAMES.join(", ")}), got ${JSON.stringify(name)}`,
  ),
);
