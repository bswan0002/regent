/** The skills OpenCode has in a workspace (#903), from its server's skill list. */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HarnessSkill, SkillReader } from "../harness/HarnessDefinition.ts";
import { readingSkills } from "../harness/skills.ts";
import { DriverError } from "../headless/Driver.ts";
import { buildServeArgs } from "./launch.ts";
import { field, type OpenCodeServerFactory, stringField } from "./OpenCodeDriver.ts";
import { startOpenCodeServer } from "./server.ts";

/**
 * A new server answers before its plugins have added their skills: OpenCode 2.5.1 gave none, then
 * its own two, then all 56 within 300 ms, and only a session waits for them. So regent reads until
 * the list has stayed the same for this many reads.
 */
const SAME_READS = 10;
const BETWEEN_READS = Duration.millis(100);
/** Some skill list is always there, OpenCode's own, so an empty one is given longer. */
const EMPTY_READS = 50;

export interface OpenCodeSkillsOptions {
  /** The `opencode` CLI. */
  readonly command: string;
  /** Starts the server. Defaults to `opencode serve`. */
  readonly server?: OpenCodeServerFactory;
}

export const openCodeSkills =
  (options: OpenCodeSkillsOptions): SkillReader =>
  (spec) =>
    readingSkills(
      "OpenCode",
      Effect.gen(function* () {
        const server = yield* (options.server ?? startOpenCodeServer)({
          command: options.command,
          args: buildServeArgs(spec.launchArgs),
          cwd: spec.cwd,
          env: spec.env,
          config: spec.env["OPENCODE_CONFIG_CONTENT"] ?? "{}",
        });
        const where = new URLSearchParams({ "location[directory]": spec.cwd }).toString();
        const read = Effect.gen(function* () {
          const data = field(yield* server.request("GET", `/api/skill?${where}`), "data");
          if (!Array.isArray(data)) {
            return yield* new DriverError({
              operation: "read",
              detail: "OpenCode sent no skill list",
            });
          }
          return data.flatMap((skill): ReadonlyArray<HarnessSkill> => {
            // The id is what a prompt names. `name` is only how OpenCode shows it.
            const name = stringField(skill, "id");
            const description = stringField(skill, "description");
            return name === undefined
              ? []
              : [{ name, ...(description === undefined ? {} : { description }) }];
          });
        });
        let last = yield* read;
        for (let same = 1; same < (last.length === 0 ? EMPTY_READS : SAME_READS);) {
          yield* Effect.sleep(BETWEEN_READS);
          const next = yield* read;
          const changed =
            next.length !== last.length || next.some(({ name }, i) => name !== last[i]!.name);
          same = changed ? 1 : same + 1;
          last = next;
        }
        return last;
      }),
    );
