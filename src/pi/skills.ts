/** The skills pi has in a workspace (#903), from `get_commands` over RPC. */
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { HarnessSkill, SkillReader } from "../harness/HarnessDefinition.ts";
import { readingSkills } from "../harness/skills.ts";
import { DriverError } from "../headless/Driver.ts";
import { DIALOG_METHODS, type PiConnect } from "./PiDriver.ts";
import { makePiRpcConnection, piRecordField, piRecordString } from "./rpc.ts";

/** pi names a skill's command after the skill, with this in front. */
const COMMAND = "skill:";

export const piSkills =
  (options: { readonly connect?: PiConnect } = {}): SkillReader =>
  (spec) =>
    readingSkills(
      "pi",
      Effect.gen(function* () {
        const pi = yield* (options.connect ?? makePiRpcConnection)({
          command: "pi",
          // Without regent's adapter, which is a Thread's.
          args: ["--mode", "rpc", "--no-session", ...spec.launchArgs],
          cwd: spec.cwd,
          env: spec.env,
        });
        // An extension that asks something as it starts would hold pi up. Nobody is there to answer.
        yield* Queue.take(pi.events).pipe(
          Effect.flatMap((record) => {
            const id = piRecordString(record, "id");
            return record["type"] === "extension_ui_request" &&
              id !== undefined &&
              DIALOG_METHODS.has(piRecordString(record, "method") ?? "")
              ? pi.send({ type: "extension_ui_response", id, cancelled: true })
              : Effect.void;
          }),
          Effect.forever,
          Effect.ignore,
          Effect.forkScoped,
        );
        const commands = piRecordField(yield* pi.request({ type: "get_commands" }), "commands");
        if (!Array.isArray(commands)) {
          return yield* new DriverError({ operation: "read", detail: "pi sent no command list" });
        }
        return commands.flatMap((command): ReadonlyArray<HarnessSkill> => {
          const name = piRecordString(command, "name");
          if (piRecordString(command, "source") !== "skill" || !name?.startsWith(COMMAND))
            return [];
          const description = piRecordString(command, "description");
          return [
            {
              name: name.slice(COMMAND.length),
              ...(description === undefined ? {} : { description }),
            },
          ];
        });
      }),
    );
