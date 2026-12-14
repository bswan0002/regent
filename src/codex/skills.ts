/** The skills Codex has in a workspace (#903), from its app-server's `skills/list`. */
import * as Effect from "effect/Effect";
import type { HarnessSkill, SkillReader } from "../harness/HarnessDefinition.ts";
import { readingSkills } from "../harness/skills.ts";
import { DriverError } from "../headless/Driver.ts";
import * as CodexError from "./appServer/errors.ts";
import { startAppServer } from "./appServer/transport.ts";
import { type AppServerFactory, field, initializeAppServer, stringField } from "./CodexDriver.ts";
import { buildAppServerArgs } from "./launch.ts";

export interface CodexSkillsOptions {
  /** The `codex` CLI. */
  readonly command: string;
  /** Starts the app-server. Defaults to `codex app-server` on a unix socket. */
  readonly appServer?: AppServerFactory;
}

const arrayField = (value: unknown, key: string): ReadonlyArray<unknown> | undefined => {
  const found = field(value, key);
  return Array.isArray(found) ? found : undefined;
};

export const codexSkills =
  (options: CodexSkillsOptions): SkillReader =>
  (spec) =>
    readingSkills(
      "Codex",
      Effect.gen(function* () {
        const server = yield* (options.appServer ?? startAppServer)({
          command: options.command,
          args: buildAppServerArgs(spec.launchArgs),
          cwd: spec.cwd,
          env: spec.env,
          // Nothing runs on an app-server with no thread, so nothing asks.
          onRequest: (request) =>
            CodexError.CodexAppServerRequestError.methodNotFound(request.method),
          onNotification: () => Effect.void,
        });
        yield* initializeAppServer(server);
        const folders = arrayField(
          yield* server.request("skills/list", { cwds: [spec.cwd] }),
          "data",
        );
        if (folders === undefined) {
          return yield* new DriverError({ operation: "read", detail: "Codex sent no skill list" });
        }
        const found = folders
          .flatMap((folder) => arrayField(folder, "skills") ?? [])
          .filter((skill) => field(skill, "enabled") !== false);
        const count = new Map<string, number>();
        for (const skill of found) {
          const name = stringField(skill, "name") ?? "";
          count.set(name, (count.get(name) ?? 0) + 1);
        }
        return found.flatMap((skill): ReadonlyArray<HarnessSkill> => {
          const name = stringField(skill, "name");
          if (name === undefined) return [];
          const description = stringField(skill, "description");
          const path = stringField(skill, "path");
          return [
            {
              name,
              ...(description === undefined ? {} : { description }),
              // Codex keeps every skill of one name, and only the path tells them apart.
              ...(path === undefined || count.get(name) === 1 ? {} : { path }),
            },
          ];
        });
      }),
    );
