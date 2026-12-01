/** Output helpers every CLI command shares. */
import { Flag } from "effect/cli";
import * as Console from "effect/Console";

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of human-readable output."),
  Flag.withDefault(false),
);

export const printJson = (value: unknown) => Console.log(JSON.stringify(value));
