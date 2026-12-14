/**
 * The skills a Thread's harness has in the Thread's workspace, for Chat's @ picker (#903). Asking
 * starts a harness process, up to a few seconds of work, so Threads launched alike share one
 * answer, and typing never asks again.
 */
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type { HarnessSkill } from "../harness/HarnessDefinition.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { DriverError } from "../headless/Driver.ts";
import { threadEnv } from "../headless/launchEnv.ts";
import { UNWRITABLE } from "../headless/mentions.ts";

/** A skill added or disabled since shows once it expires. */
const LISTING_TTL = "30 seconds";
/** The picker shows the start of one line. */
const DESCRIPTION_CHARS = 300;

const Launch = Schema.fromJsonString(
  Schema.Struct({
    harness: Schema.String,
    cwd: Schema.String,
    args: Schema.Array(Schema.String),
    env: Schema.Record(Schema.String, Schema.String),
  }),
);
const encodeLaunch = Schema.encodeSync(Launch);
const decodeLaunch = Schema.decodeSync(Launch);

/** As the picker takes them: one of each, with a name a composer can hold. */
const listed = (found: ReadonlyArray<HarnessSkill>): ReadonlyArray<HarnessSkill> => {
  const seen = new Set<string>();
  return found.flatMap(({ name, description, path }) => {
    const key = `${name}\n${path ?? ""}`;
    if (name === "" || UNWRITABLE.test(name) || seen.has(key)) return [];
    seen.add(key);
    const about = description?.replace(/\s+/g, " ").trim().slice(0, DESCRIPTION_CHARS);
    return [
      { name, ...(about ? { description: about } : {}), ...(path === undefined ? {} : { path }) },
    ];
  });
};

export const makeSkillSearch = Effect.fn("makeSkillSearch")(function* (harnesses: HarnessRegistry) {
  const listings = yield* Cache.makeWith(
    (launch: string) => {
      const { harness, cwd, args, env } = decodeLaunch(launch);
      const read = harnesses.get(harness)?.skills;
      return read === undefined
        ? Effect.fail(
            new DriverError({ operation: "list skills", detail: `${harness} gives no list` }),
          )
        : read({ cwd, env: threadEnv(env), launchArgs: args }).pipe(Effect.map(listed));
    },
    { capacity: 32, timeToLive: (exit) => (Exit.isSuccess(exit) ? LISTING_TTL : 0) },
  );
  return (launch: (typeof Launch)["Type"]) => Cache.get(listings, encodeLaunch(launch));
});
