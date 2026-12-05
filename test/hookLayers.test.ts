/**
 * Hook layers and inspection (#176, ADR-0015), driven over the daemon socket with the fake hook
 * runner: global, project, and role hooks; a project's role entry replacing the global role's; a
 * bad entry disabling only itself; `.regent.toml` refused; `regent hooks`, `regent hooks test`,
 * and the hook runs `regent show` lists.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a repo's .regent.toml.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeCli } from "./cliInProcess.ts";
import { type DelegateFixture, piTurn, setupDelegate, single } from "./delegateFixture.ts";

const argvsOf = (fixture: DelegateFixture, threadId: string, event: string) =>
  fixture.world.hooks.runs
    .filter((run) => run.payload.thread?.id === threadId && run.payload.event === event)
    .map((run) => run.argv.join(" "));

/** Drains, then checks that the Thread's hooks have finished, as `regent show` records them. */
const finished = (fixture: DelegateFixture, threadId: string, count: number) =>
  Effect.gen(function* () {
    yield* fixture.world.drain();
    const thread = yield* fixture.regent.show(threadId);
    expect(thread.recentHookRuns.length).toBeGreaterThanOrEqual(count);
    return thread;
  });

const cliOf = (fixture: DelegateFixture) => {
  const { run } = makeCli(fixture.world);
  return (...args: ReadonlyArray<string>) => run(args, { cwd: fixture.alpha });
};

describe("Hook layers", () => {
  it.effect(
    "global, project, and role hooks all run for one event, in that order, the role's only for its Threads",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          config: '[hooks]\npost-create = ["global"]',
          project: '[hooks]\npost-create = ["project"]',
          roles: { reviewer: '[hooks.post-create]\nfirst = ["role", "1"]\nsecond = ["role", "2"]' },
        });
        const reviewer = (yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          name: "rev",
          role: "reviewer",
        })).thread;
        const plain = (yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          name: "plain",
        })).thread;
        yield* finished(fixture, reviewer.id, 4);
        yield* finished(fixture, plain.id, 2);
        expect(argvsOf(fixture, reviewer.id, "post-create")).toEqual([
          "global",
          "project",
          "role 1",
          "role 2",
        ]);
        expect(argvsOf(fixture, plain.id, "post-create")).toEqual(["global", "project"]);
      }).pipe(Effect.scoped),
  );

  it.effect("pre-start hooks layer as the rest do: global, project, then role", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks]\npre-start = ["global"]',
        project: '[hooks]\npre-start = ["project"]',
        roles: { reviewer: '[hooks]\npre-start = ["role"]' },
      });
      const reviewer = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "rev",
        role: "reviewer",
      })).thread;
      const plain = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "plain",
      })).thread;
      yield* finished(fixture, reviewer.id, 3);
      yield* finished(fixture, plain.id, 2);
      expect(argvsOf(fixture, reviewer.id, "pre-start")).toEqual(["global", "project", "role"]);
      expect(argvsOf(fixture, plain.id, "pre-start")).toEqual(["global", "project"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a project's [roles.<name>.hooks] entry replaces the global role's for that event only",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({
          project: '[roles.reviewer.hooks]\npost-create = ["project-role-create"]',
          roles: {
            reviewer: '[hooks]\npost-create = ["role-create"]\npost-archive = ["role-archive"]',
          },
        });
        const reviewer = (yield* fixture.world.verbs.human.create({
          where: { project: "alpha" },
          name: "rev",
          role: "reviewer",
        })).thread;
        yield* finished(fixture, reviewer.id, 1);
        yield* fixture.world.regent.archive(reviewer.id);
        yield* finished(fixture, reviewer.id, 2);
        expect(argvsOf(fixture, reviewer.id, "post-create")).toEqual(["project-role-create"]);
        expect(argvsOf(fixture, reviewer.id, "post-archive")).toEqual(["role-archive"]);
      }).pipe(Effect.scoped),
  );

  it.effect("a mistake in one entry disables only that entry, and says where", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: [
          "[hooks]",
          'post-create = ["global"]',
          "post-archive = 5",
          'post-turn = ["x"]',
          "[hooks.post-attention]",
          '"bad name" = ["x"]',
          'good = ["y"]',
        ].join("\n"),
        project: '[hooks]\npost-create = []\npost-archive = ["project-archive"]',
        roles: { reviewer: 'hooks = "not a table"\nmodel = "pi-model"' },
      });
      // Neither config.toml nor the project file nor the role is disabled.
      const thread = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "t",
        role: "reviewer",
      })).thread;
      yield* fixture.world.regent.archive(thread.id);
      yield* finished(fixture, thread.id, 2);
      expect(argvsOf(fixture, thread.id, "post-create")).toEqual(["global"]);
      expect(argvsOf(fixture, thread.id, "post-archive")).toEqual(["project-archive"]);

      const list = yield* fixture.world.query("hook.list", { project: "alpha" });
      const config = NodePath.join(fixture.world.configDir, "config.toml");
      const project = NodePath.join(fixture.world.configDir, "projects", "alpha.toml");
      const role = NodePath.join(fixture.world.configDir, "roles", "reviewer.toml");
      expect(list.problems).toEqual([
        { file: config, key: "hooks.post-archive", problem: expect.stringMatching(/argv/) },
        {
          file: config,
          key: "hooks.post-turn",
          problem: expect.stringContaining('"post-turn" is not a hook event'),
        },
        {
          file: config,
          key: "hooks.post-attention.bad name",
          problem: expect.stringContaining("not a valid hook name"),
        },
        { file: project, key: "hooks.post-create", problem: expect.stringMatching(/argv/) },
        { file: role, key: "hooks", problem: expect.stringContaining("must be a table") },
      ]);
      expect(list.hooks.map((hook) => `${hook.event} ${hook.name}`)).toEqual([
        "post-create post-create",
        "post-archive post-archive",
        "post-attention good",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("[hooks] in a repo's .regent.toml is an error naming the file and why", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const file = NodePath.join(NodeFS.realpathSync(fixture.alpha), ".regent.toml");
      NodeFS.writeFileSync(file, '[hooks]\npost-create = ["from-the-repo"]\n');
      const thread = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "t",
      })).thread;
      const list = yield* fixture.world.query("hook.list", { project: "alpha" });
      expect(list.hooks).toEqual([]);
      expect(list.problems).toEqual([
        {
          file,
          key: "hooks",
          problem: expect.stringContaining(
            "cannot define hooks, so cloning a repo, or an agent editing one, never makes Regent run its code (ADR-0011)",
          ),
        },
      ]);
      // The workspace settings the file also holds are refused with the same reason.
      const isolated = yield* fixture.world
        .dispatch("thread.delegate", { project: "alpha", task: "Go.", isolation: "isolated" })
        .pipe(Effect.flip);
      expect(String(isolated.message)).toContain(`${file}: hooks: a repo's .regent.toml cannot`);
      yield* fixture.world.drain();
      expect(
        fixture.world.hooks.runs.filter((run) => run.payload.thread?.id === thread.id),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("seeing hooks", () => {
  it.effect("regent hooks lists each hook's event, command, and source, and --json the same", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks]\npost-create = "announce.sh"',
        project: '[hooks.post-archive]\ntidy = ["tidy", "--all"]',
        roles: { reviewer: '[hooks]\npost-request-end = ["say done"]' },
      });
      const cli = cliOf(fixture);
      const config = NodePath.join(fixture.world.configDir, "config.toml");
      const project = NodePath.join(fixture.world.configDir, "projects", "alpha.toml");
      const role = NodePath.join(fixture.world.configDir, "roles", "reviewer.toml");
      const expected = [
        {
          event: "post-create",
          name: "post-create",
          argv: [NodePath.join(fixture.world.configDir, "announce.sh")],
          source: config,
          key: "hooks.post-create",
          layer: "global",
        },
        {
          event: "post-archive",
          name: "tidy",
          argv: ["tidy", "--all"],
          source: project,
          key: "hooks.post-archive.tidy",
          layer: "project",
        },
        {
          event: "post-request-end",
          name: "post-request-end",
          argv: ["say done"],
          source: role,
          key: "hooks.post-request-end",
          layer: "role",
          role: "reviewer",
        },
      ];
      const json = yield* cli("hooks", "--json");
      expect(json.code).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual({ project: "alpha", hooks: expected, problems: [] });

      const human = yield* cli("hooks");
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("Hooks in project alpha:");
      expect(human.stdout).toContain(
        `post-create\n  hook:post-create  ${NodePath.join(fixture.world.configDir, "announce.sh")}  global: ${config}, hooks.post-create`,
      );
      expect(human.stdout).toContain(
        `post-archive\n  hook:tidy  tidy --all  project: ${project}, hooks.post-archive.tidy`,
      );
      expect(human.stdout).toContain(
        `post-request-end\n  hook:post-request-end  "say done"  role reviewer: ${role}, hooks.post-request-end`,
      );

      // Outside every project: global hooks and global roles' only.
      const global = yield* fixture.world.query("hook.list", { cwd: fixture.world.configDir });
      expect(global.project).toBeNull();
      expect(global.hooks.map((hook) => hook.layer)).toEqual(["global", "role"]);
    }).pipe(Effect.scoped),
  );

  it.effect("regent hooks test prints the payload a real event gives, and runs nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks]\npost-create = ["created"]\npost-request-end = ["ended"]',
      });
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
      })).thread;
      const real = yield* fixture.world.hooks.next;
      yield* finished(fixture, lead.id, 1);

      const preview = yield* fixture.world.query("hook.test", {
        project: "alpha",
        event: "post-create",
        ref: "lead",
      });
      expect(preview.hooks).toHaveLength(1);
      const hook = preview.hooks[0]!;
      expect(hook).toMatchObject({ name: "post-create", argv: ["created"], cwd: real.cwd });
      // The same input, the Thread as it is now.
      expect(hook.input).toEqual({ ...real.payload, thread: yield* fixture.regent.show(lead.id) });

      // post-request-end shows the last Request the Thread served, as its real run did.
      const delegated = single(
        (yield* fixture.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Say done.",
          name: "kid",
        })).delegated,
      );
      const child = yield* fixture.world.processOf(fixture.world.pi, delegated.thread.id);
      expect(child.prompts).toHaveLength(1);
      yield* piTurn(child, "done");
      yield* fixture.world.drain();
      const ended = fixture.world.hooks.runs.filter(
        (run) => run.payload.event === "post-request-end",
      );
      expect(ended).toHaveLength(1);
      const served = yield* fixture.world.query("hook.test", {
        project: "alpha",
        event: "post-request-end",
        ref: "kid",
      });
      expect(served.hooks[0]!.input).toMatchObject({ request: ended[0]!.payload["request"] });
      expect((served.hooks[0]!.input as { request: { id: string } }).request.id).toBe(
        delegated.requestId,
      );

      // A Thread that has served nothing has nothing to show.
      const none = yield* cliOf(fixture)("hooks", "test", "post-request-end", "lead");
      expect(none.code).toBe(1);
      expect(none.stderr).toContain("has served no Request that has ended");

      const runs = fixture.world.hooks.runs.length;
      const human = yield* cliOf(fixture)("hooks", "test", "post-create", "lead");
      expect(human.stdout).toContain(
        "post-create for lead would run 1 hook, in this order. Nothing ran.",
      );
      expect(human.stdout).toContain(`  command  created\n  cwd      ${real.cwd}\n  stdin\n    {`);
      yield* fixture.world.drain();
      expect(fixture.world.hooks.runs).toHaveLength(runs);
    }).pipe(Effect.scoped),
  );

  it.effect("regent show lists recent hook runs with event, hook, outcome, and time", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        config: '[hooks.post-create]\nfine = ["fine"]\nbroken = ["broken"]',
      });
      fixture.world.hooks.play((run) =>
        Effect.succeed(
          run.argv[0] === "broken"
            ? { ok: false, detail: "exit code 3: no such file" }
            : { ok: true },
        ),
      );
      const thread = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "t",
      })).thread;
      const shown = yield* finished(fixture, thread.id, 2);
      expect(shown.recentHookRuns).toEqual([
        {
          event: "post-create",
          hook: "broken",
          source: NodePath.join(fixture.world.configDir, "config.toml"),
          outcome: "failed",
          detail: "exit code 3: no such file",
          finishedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        },
        {
          event: "post-create",
          hook: "fine",
          source: NodePath.join(fixture.world.configDir, "config.toml"),
          outcome: "succeeded",
          detail: null,
          finishedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        },
      ]);
      const human = yield* cliOf(fixture)("show", "t");
      expect(human.stdout).toMatch(
        /recent hook runs\s*\n\s+\S+ {2}post-create hook:broken failed: exit code 3: no such file\n\s+\S+ {2}post-create hook:fine succeeded/,
      );
    }).pipe(Effect.scoped),
  );
});
