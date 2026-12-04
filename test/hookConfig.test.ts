/**
 * Hook layering (#176), as table tests through `hookConfig.ts`'s public functions: which commands
 * one event runs for a Thread, from `config.toml`, its project file, and its role.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes real config, project, and role files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Config from "../src/config/Config.ts";
import { threadHooks } from "../src/hooks/hookConfig.ts";
import { tempStateDir } from "./harness.ts";

interface Files {
  readonly config?: string;
  readonly project?: string;
  readonly roles?: Readonly<Record<string, string>>;
  readonly scripts?: ReadonlyArray<string>;
}

/** Writes the files, and returns the config dir and what loads from it. */
const configFrom = (files: Files) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const write = (path: string, text: string) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, path)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, path), text);
    };
    NodeFS.mkdirSync(NodePath.join(dir, "root"));
    if (files.config !== undefined) write("config.toml", files.config);
    write("projects/alpha.toml", `root = "${NodePath.join(dir, "root")}"\n${files.project ?? ""}`);
    for (const [name, text] of Object.entries(files.roles ?? {})) write(`roles/${name}.toml`, text);
    for (const script of files.scripts ?? []) write(script, "#!/bin/sh\n");
    return { dir, config: Config.load(dir) };
  });

/** `event name: argv` for each hook a reviewer Thread of alpha runs, in order. */
const run = (files: Files, role: string | null = "reviewer") =>
  configFrom(files).pipe(
    Effect.map(({ dir, config }) => {
      const set = threadHooks(config, { project: "alpha", role });
      return {
        hooks: set.hooks.map(
          (hook) => `${hook.event} ${hook.name}: ${hook.argv.join(" ").replaceAll(dir, "<dir>")}`,
        ),
        problems: set.problems.map((problem) =>
          `${NodePath.relative(dir, problem.file)}: ${problem.key ?? ""}`.trim(),
        ),
      };
    }),
  );

const cases: ReadonlyArray<{
  readonly name: string;
  readonly files: Files;
  readonly role?: string | null;
  readonly hooks: ReadonlyArray<string>;
  readonly problems?: ReadonlyArray<string>;
}> = [
  { name: "no config at all runs nothing", files: {}, hooks: [] },
  {
    name: "an argv, a script path, and a named table, the table in file order",
    files: {
      config: [
        "[hooks]",
        'post-create = ["notify-send", "created"]',
        'post-archive = "archived.sh"',
        "[hooks.post-attention]",
        'zeta = ["z"]',
        'alpha = "~/bin/a"',
      ].join("\n"),
    },
    hooks: [
      "post-create post-create: notify-send created",
      "post-archive post-archive: <dir>/archived.sh",
      "post-attention zeta: z",
      `post-attention alpha: ${process.env["HOME"]}/bin/a`,
    ],
  },
  {
    name: "global, then project, then role, for each event",
    files: {
      config: '[hooks]\npost-create = ["g"]\npost-archive = ["g"]',
      project: '[hooks]\npost-archive = ["p"]\npost-create = ["p"]',
      roles: { reviewer: '[hooks]\npost-create = ["r"]' },
    },
    hooks: [
      "post-create post-create: g",
      "post-create post-create: p",
      "post-create post-create: r",
      "post-archive post-archive: g",
      "post-archive post-archive: p",
    ],
  },
  {
    name: "a project script path is relative to the config directory, not the project root",
    files: { project: '[hooks]\npost-create = "hooks/p.sh"' },
    hooks: ["post-create post-create: <dir>/hooks/p.sh"],
  },
  {
    name: "a Thread of another role runs no role hooks",
    files: { roles: { reviewer: '[hooks]\npost-create = ["r"]' } },
    role: "general",
    hooks: [],
  },
  {
    name: "a Thread from before roles runs no role hooks",
    files: { roles: { reviewer: '[hooks]\npost-create = ["r"]' } },
    role: null,
    hooks: [],
  },
  {
    name: "a project's [roles.<name>.hooks] replaces the global role's entry, event by event",
    files: {
      roles: { reviewer: '[hooks]\npost-create = ["global-role"]\npost-archive = ["kept"]' },
      project: '[roles.reviewer.hooks.post-create]\nmine = ["project-role"]',
    },
    hooks: ["post-create mine: project-role", "post-archive post-archive: kept"],
  },
  {
    name: "a role only the project defines has hooks",
    files: { project: '[roles.reviewer]\nhooks = { post-create = ["only-here"] }' },
    hooks: ["post-create post-create: only-here"],
  },
  {
    name: "a bad entry is disabled and the rest run",
    files: {
      config: '[hooks]\npost-create = ["ok"]\npost-archive = []\npost-later = ["x"]',
      project: '[hooks.post-create]\n"no good" = ["x"]\nfine = ["f"]\nempty = ""',
    },
    hooks: ["post-create post-create: ok", "post-create fine: f"],
    problems: [
      "config.toml: hooks.post-archive",
      "config.toml: hooks.post-later",
      "projects/alpha.toml: hooks.post-create.no good",
      "projects/alpha.toml: hooks.post-create.empty",
    ],
  },
  {
    name: "a project's bad role entry still replaces the global role's",
    files: {
      roles: { reviewer: '[hooks]\npost-create = ["global-role"]' },
      project: "[roles.reviewer.hooks]\npost-create = 3",
    },
    hooks: [],
    problems: ["projects/alpha.toml: roles.reviewer.hooks.post-create"],
  },
  {
    name: "while config.toml is invalid no hook runs, from any layer",
    files: {
      config: 'wake_budget = "many"\n[hooks]\npost-create = ["g"]',
      project: '[hooks]\npost-create = ["p"]',
      roles: { reviewer: '[hooks]\npost-create = ["r"]' },
    },
    hooks: [],
    problems: ["config.toml: wake_budget"],
  },
  {
    name: "a disabled project's hooks and its roles' do not run, and say so",
    files: {
      config: '[hooks]\npost-create = ["g"]',
      project: 'unknown_key = 1\n[hooks]\npost-create = ["p"]',
    },
    hooks: ["post-create post-create: g"],
    problems: ["projects/alpha.toml: unknown_key"],
  },
  {
    name: "a role file that is not TOML disables its hooks and no one else's",
    files: { config: '[hooks]\npost-create = ["g"]', roles: { reviewer: "hooks = [" } },
    hooks: ["post-create post-create: g"],
    problems: ["roles/reviewer.toml:"],
  },
];

describe("Hook layering", () => {
  it.effect.each(cases)("$name", (each) =>
    Effect.gen(function* () {
      const result = yield* run(each.files, each.role === undefined ? "reviewer" : each.role);
      expect(result.hooks).toEqual(each.hooks);
      expect(result.problems).toEqual(each.problems ?? []);
    }).pipe(Effect.scoped),
  );

  it.effect("a bad [hooks] entry never makes config.toml or the project file invalid", () =>
    Effect.gen(function* () {
      const { config } = yield* configFrom({
        config: "[hooks]\npost-turn = 1",
        project: "[hooks]\npost-create = 1",
      });
      expect("problem" in config.settings).toBe(false);
      expect(config.projectProblems).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
