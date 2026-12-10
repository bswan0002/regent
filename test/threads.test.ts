/**
 * Projects and Thread identity, driven over the daemon socket as the CLI drives it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config and project files and directories.
import { describe, expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { InputOf, PayloadOf } from "../src/engine/Operation.ts";
import {
  type ListResult,
  type ThreadCreate,
  ThreadList,
  type ThreadShow,
} from "../src/threads/operations.ts";
import { accepted, isRejection, type Rejection, refusal, tempStateDir } from "./harness.ts";
import { makeWorld } from "./world.ts";
import { createdThread, flatCreate } from "./createFixture.ts";

interface Fixture {
  readonly root: string;
  readonly configDir: string;
  /** A project directory, already declared as project `alpha`. */
  readonly alpha: string;
  readonly beta: string;
  readonly outside: string;
  readonly writeProject: (name: string, toml: string) => void;
  readonly writeSettings: (toml: string) => void;
}

const makeFixture: Effect.Effect<Fixture, never, Scope.Scope> = Effect.gen(function* () {
  const root = yield* tempStateDir;
  const configDir = NodePath.join(root, "config");
  const dir = (name: string) => {
    const path = NodePath.join(root, name);
    NodeFS.mkdirSync(path, { recursive: true });
    return path;
  };
  const writeProject = (name: string, toml: string) => {
    NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(configDir, "projects", `${name}.toml`), toml);
  };
  const writeSettings = (toml: string) => {
    NodeFS.mkdirSync(configDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(configDir, "config.toml"), toml);
  };
  const alpha = dir("alpha");
  const beta = dir("beta");
  writeProject("alpha", `root = "${alpha}"\n[defaults]\nmodel = "opus"\n`);
  writeProject(
    "beta",
    `root = "${beta}"\nrex_session = "b"\n[defaults]\nharness = "pi"\nmodel = "m"\n`,
  );
  return { root, configDir, alpha, beta, outside: dir("outside"), writeProject, writeSettings };
});

/** Boots the daemon on the fixture's config, with pi and Claude on fake drivers. */
const bootWorld = (fixture: Fixture, stateDir?: string) =>
  makeWorld({
    root: fixture.root,
    ...(stateDir === undefined ? {} : { stateDir }),
    drivers: ({ pi, claude }) => ({ pi: pi.driver, claude: claude.driver }),
  });

const boot = (fixture: Fixture, stateDir?: string) =>
  Effect.gen(function* () {
    const world = yield* bootWorld(fixture, stateDir);
    return {
      dispatch: world.dispatchReply,
      query: world.tryQuery,
      /** The Thread a single create made, or the rejection. */
      create: (payload: PayloadOf<typeof ThreadCreate>) =>
        world
          .tryDispatch("thread.create", flatCreate(payload))
          .pipe(Effect.map((reply) => (isRejection(reply) ? reply : createdThread(reply)))),
      resolveId: (ref: string, cwd?: string) =>
        world
          .query("thread.resolve", { ref, ...(cwd ? { cwd } : {}) })
          .pipe(Effect.map((view) => view.id)),
    };
  });

const setup = Effect.gen(function* () {
  const fixture = yield* makeFixture;
  return { fixture, regent: yield* boot(fixture) };
});

const names = (list: ListResult | Rejection) =>
  accepted(list).threads.map((thread) => `${thread.project}:${thread.name}`);

describe("regent create", () => {
  it.effect("defaults to the project whose directory holds the cwd, and to its defaults", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      NodeFS.mkdirSync(NodePath.join(fixture.beta, "src"));

      const inAlpha = yield* regent.create({ cwd: fixture.alpha });
      const inBetaSubdir = yield* regent.create({ cwd: NodePath.join(fixture.beta, "src") });

      expect(inAlpha).toMatchObject({
        project: "alpha",
        name: "general-1",
        harness: "claude",
        model: "opus",
        permissionMode: "auto",
        cwd: NodeFS.realpathSync(fixture.alpha),
        mode: "headless",
        turnState: "idle",
        inboxCount: 0,
        wakeBudgetLeft: 20,
        archivedAt: null,
      });
      expect(inBetaSubdir).toMatchObject({ project: "beta", name: "general-1", harness: "pi" });
    }).pipe(Effect.scoped),
  );

  it.effect("takes the harness, model, permission mode, and name from the command", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      const created = yield* regent.create({
        cwd: fixture.outside,
        project: "alpha",
        name: "reviewer",
        overrides: { harness: "pi", model: "sonnet", permissionMode: "plan" },
      });
      expect(created).toMatchObject({
        project: "alpha",
        name: "reviewer",
        harness: "pi",
        model: "sonnet",
        permissionMode: "plan",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "outside every project directory makes a Thread with no project, unless one is named",
    () =>
      Effect.gen(function* () {
        const { fixture, regent } = yield* setup;
        const outside = yield* regent.create({
          cwd: fixture.outside,
          overrides: { model: "opus" },
        });
        expect(accepted(outside)).toMatchObject({
          project: "~",
          cwd: NodeFS.realpathSync(fixture.outside),
        });
        const unknown = yield* regent.create({ cwd: fixture.outside, project: "alpah" });
        expect(unknown).toMatchObject({
          error: { message: expect.stringContaining('No project named "alpah". ') },
        });
        expect(refusal(unknown).error.message).toContain("Did you mean: alpha?");
      }).pipe(Effect.scoped),
  );

  it.effect("names Threads by role and the lowest counter free among live Threads", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      const cwd = fixture.alpha;
      yield* regent.create({ cwd });
      yield* regent.create({ cwd });
      yield* regent.create({ cwd, overrides: { harness: "pi" } });
      yield* regent.create({ cwd: fixture.beta, overrides: { harness: "claude" } });
      const second = yield* regent.resolveId("general-2", cwd);
      yield* regent.dispatch("thread.archive", {}, second);
      const reused = yield* regent.create({ cwd });
      const fourth = yield* regent.create({ cwd });

      expect(reused).toMatchObject({ name: "general-2" });
      expect(fourth).toMatchObject({ name: "general-4" });
      const list = yield* regent.query("thread.list", { all: true });
      expect(names(list)).toEqual([
        "alpha:general-1",
        "alpha:general-3",
        "alpha:general-2",
        "alpha:general-4",
        "beta:general-1",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a name already live in the project, and invalid names", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      yield* regent.create({ cwd: fixture.alpha, name: "dev" });

      const duplicate = yield* regent.create({ cwd: fixture.alpha, name: "dev" });
      const otherProject = yield* regent.create({ cwd: fixture.beta, name: "dev" });
      const colon = yield* regent.create({ cwd: fixture.alpha, name: "a:b" });
      const idShaped = yield* regent.create({
        cwd: fixture.alpha,
        name: "0b6c2f0e-9a9d-4d6e-8d8e-6f1f6e2b3c4d",
      });
      // `human` names the human where a Thread goes, as in regent_send's `to` (#771).
      const human = yield* regent.create({ cwd: fixture.alpha, name: "human" });

      expect(duplicate).toMatchObject({
        error: { message: expect.stringContaining('already has a live Thread named "dev"') },
      });
      expect(otherProject).toMatchObject({ project: "beta", name: "dev" });
      expect(colon).toMatchObject({ error: { message: expect.stringContaining("not a valid") } });
      expect(idShaped).toMatchObject({
        error: { message: expect.stringContaining("looks like a Thread id") },
      });
      expect(human).toMatchObject({
        error: { message: expect.stringContaining('"human" names the human') },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("with no model named anywhere, leaves it to the harness (#245)", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      fixture.writeProject("bare", `root = "${fixture.outside}"\n`);
      const created = yield* regent.create({ cwd: fixture.outside });
      expect(created).toMatchObject({ project: "bare", model: null });
    }).pipe(Effect.scoped),
  );

  it.effect("returns the first Thread again for a repeated command id", () =>
    Effect.gen(function* () {
      const { fixture } = yield* setup;
      const { client } = yield* bootWorld(fixture);
      const command = {
        commandId: "same",
        type: "thread.create",
        payload: { cwd: fixture.alpha },
      };
      const first = accepted(yield* client.send(command));
      const second = accepted(yield* client.send(command));
      expect(second.replayed).toBe(true);
      expect(second.result).toEqual(first.result);
      const list = yield* client.query(ThreadList, { all: true });
      expect(names(list)).toEqual(["alpha:general-1"]);
    }).pipe(Effect.scoped),
  );
});

describe("config", () => {
  it.effect(
    "a bad project file disables only that project, naming the file, key, and problem",
    () =>
      Effect.gen(function* () {
        const { fixture, regent } = yield* setup;
        const file = NodePath.join(fixture.configDir, "projects", "beta.toml");
        fixture.writeProject("beta", `root = "${fixture.beta}"\n[defaults]\nharness = "gemini"\n`);

        const good = yield* regent.create({ cwd: fixture.alpha });
        const bad = yield* regent.create({ cwd: fixture.outside, project: "beta" });
        const list = yield* regent.query("thread.list", { all: true });

        expect(good).toMatchObject({ project: "alpha" });
        expect(refusal(bad).error.message).toContain(`${file}: defaults.harness: Expected`);
        expect(accepted(list).problems).toEqual([
          expect.stringContaining(`${file}: defaults.harness:`),
        ]);
        expect(names(list)).toEqual(["alpha:general-1"]);
      }).pipe(Effect.scoped),
  );

  it.effect("inside a disabled project's directory, commands stay scoped to it and fail", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      yield* regent.create({ cwd: fixture.alpha });
      yield* regent.create({ cwd: fixture.beta, name: "dev" });
      fixture.writeProject("beta", `root = "${fixture.beta}"\nrex_session = 3\n`);

      const created = refusal(yield* regent.create({ cwd: fixture.beta }));
      const list = accepted(yield* regent.query("thread.list", { cwd: fixture.beta }));
      const shown = accepted(yield* regent.query("thread.show", { ref: "dev", cwd: fixture.beta }));
      const other = refusal(
        yield* regent.query("thread.show", {
          ref: "general-1",
          cwd: fixture.beta,
        }),
      );

      expect(created.error.message).toContain('Project "beta" is disabled');
      expect(created.error.message).toContain("beta.toml: rex_session: ");
      expect(list.project).toBe("beta");
      expect(names(list)).toEqual(["beta:dev"]);
      expect(shown.name).toBe("dev");
      expect(other.error.message).toBe('No live Thread named "general-1" in project "beta".');
    }).pipe(Effect.scoped),
  );

  it.effect("reports TOML syntax errors with line and column, and unknown keys by name", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      fixture.writeProject("broken", `root = \n`);
      fixture.writeProject("typo", `root = "${fixture.outside}"\nrex_sesion = "x"\n`);
      fixture.writeProject("missing", `root = "${NodePath.join(fixture.outside, "nope")}"\n`);
      fixture.writeProject("relative", `root = "some/dir"\n`);

      const list = accepted(yield* regent.query("thread.list", { all: true }));
      const projects = NodePath.join(fixture.configDir, "projects");
      expect(list.problems).toEqual([
        expect.stringMatching(
          new RegExp(`^${NodePath.join(projects, "broken.toml")}: line 1, column \\d+: `),
        ),
        `${NodePath.join(projects, "missing.toml")}: root: ${NodePath.join(fixture.outside, "nope")} is not an existing directory`,
        `${NodePath.join(projects, "relative.toml")}: root: must be an absolute path or start with ~/, got "some/dir"`,
        expect.stringMatching(new RegExp(`^${NodePath.join(projects, "typo.toml")}: rex_sesion: `)),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("a bad global config fails Thread commands with the file, key, and problem", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      fixture.writeSettings(`wake_budget = 0\n`);
      const file = NodePath.join(fixture.configDir, "config.toml");

      const created = yield* regent.create({ cwd: fixture.alpha });
      const list = yield* regent.query("thread.list", {});

      for (const reply of [created, list]) {
        expect(refusal(reply).error.message).toContain(`${file}: wake_budget: `);
      }

      fixture.writeSettings(`wake_budget = 5\n`);
      const fixed = yield* regent.create({ cwd: fixture.alpha });
      expect(fixed).toMatchObject({ wakeBudgetLeft: 5 });
    }).pipe(Effect.scoped),
  );
});

describe("Thread addressing", () => {
  it.effect("resolves name in the current project, project/name, and id", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      const a = accepted(yield* regent.create({ cwd: fixture.alpha, name: "dev" }));
      const b = accepted(yield* regent.create({ cwd: fixture.beta, name: "dev" }));

      const show = (input: InputOf<typeof ThreadShow>) =>
        regent.query("thread.show", input).pipe(Effect.map((view) => accepted(view).id));

      expect(yield* show({ ref: "dev", cwd: fixture.alpha })).toBe(a.id);
      expect(yield* show({ ref: "dev", cwd: fixture.beta })).toBe(b.id);
      expect(yield* show({ ref: "dev", cwd: fixture.alpha, project: "beta" })).toBe(b.id);
      expect(yield* show({ ref: "beta:dev", cwd: fixture.alpha })).toBe(b.id);
      expect(yield* show({ ref: b.id, cwd: fixture.alpha })).toBe(b.id);
      expect(yield* show({ ref: b.id.toUpperCase(), cwd: fixture.alpha })).toBe(b.id);
    }).pipe(Effect.scoped),
  );

  it.effect("fails an unknown name with a did-you-mean list and never picks a near match", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      yield* regent.create({ cwd: fixture.alpha, name: "reviewer" });
      yield* regent.create({ cwd: fixture.alpha, name: "reviewer-2" });
      yield* regent.create({ cwd: fixture.alpha, name: "planner" });

      const typo = refusal(
        yield* regent.query("thread.show", {
          ref: "reveiwer",
          cwd: fixture.alpha,
        }),
      );
      const qualified = refusal(
        yield* regent.query("thread.show", {
          ref: "alpha:planer",
          cwd: fixture.outside,
        }),
      );
      const nothingClose = refusal(
        yield* regent.query("thread.show", {
          ref: "zzzzzzzz",
          cwd: fixture.alpha,
        }),
      );

      expect(typo.error).toEqual({
        code: "rejected",
        message: 'No live Thread named "reveiwer" in project "alpha". Did you mean: reviewer?',
      });
      expect(qualified.error.message).toBe(
        'No live Thread named "planer" in project "alpha". Did you mean: alpha:planner?',
      );
      expect(nothingClose.error.message).toBe(
        'No live Thread named "zzzzzzzz" in project "alpha".',
      );
    }).pipe(Effect.scoped),
  );

  it.effect("outside a project, matches a bare name only when one project has it", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      const only = accepted(yield* regent.create({ cwd: fixture.alpha, name: "solo" }));
      yield* regent.create({ cwd: fixture.alpha, name: "dev" });
      yield* regent.create({ cwd: fixture.beta, name: "dev" });

      const solo = accepted(
        yield* regent.query("thread.show", {
          ref: "solo",
          cwd: fixture.outside,
        }),
      );
      const ambiguous = refusal(
        yield* regent.query("thread.show", {
          ref: "dev",
          cwd: fixture.outside,
        }),
      );

      expect(solo.id).toBe(only.id);
      expect(ambiguous.error.message).toBe(
        '"dev" names a Thread in more than one project: alpha:dev, beta:dev. Use project:name.',
      );
    }).pipe(Effect.scoped),
  );
});

describe("regent rename", () => {
  it.effect("renames with no redirect left behind", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      const created = accepted(yield* regent.create({ cwd: fixture.alpha }));

      const renamed = accepted(
        yield* regent.dispatch("thread.rename", { name: "lead" }, created.id),
      );
      const byOld = refusal(
        yield* regent.query("thread.show", {
          ref: "general-1",
          cwd: fixture.alpha,
        }),
      );
      const byNew = accepted(
        yield* regent.query("thread.show", {
          ref: "lead",
          cwd: fixture.alpha,
        }),
      );

      expect(renamed.result).toMatchObject({
        id: created.id,
        name: "lead",
        previousName: "general-1",
      });
      expect(byOld.error.message).toBe('No live Thread named "general-1" in project "alpha".');
      expect(byNew.id).toBe(created.id);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a name another live Thread in the project holds", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      yield* regent.create({ cwd: fixture.alpha, name: "taken" });
      const other = accepted(yield* regent.create({ cwd: fixture.alpha }));

      const refused = refusal(yield* regent.dispatch("thread.rename", { name: "taken" }, other.id));
      const invalid = refusal(
        yield* regent.dispatch("thread.rename", { name: "bad name" }, other.id),
      );
      const human = refusal(yield* regent.dispatch("thread.rename", { name: "human" }, other.id));
      expect(human.error.message).toContain("so it cannot be a Thread name");

      expect(refused.error.message).toContain('already has a live Thread named "taken"');
      expect(invalid.error.message).toContain("not a valid Thread name");
    }).pipe(Effect.scoped),
  );

  it.effect("the unique index refuses two Threads racing to the same name", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      const ids = yield* Effect.forEach(Array.from({ length: 6 }), () =>
        regent.create({ cwd: fixture.alpha }).pipe(Effect.map((view) => accepted(view).id)),
      );

      const replies = yield* Effect.forEach(
        ids,
        (id) => regent.dispatch("thread.rename", { name: "winner" }, id),
        { concurrency: "unbounded" },
      );

      const ok = replies.filter((reply) => !isRejection(reply));
      const refused = replies.filter(isRejection);
      expect(ok).toHaveLength(1);
      for (const reply of refused) {
        expect(reply.error).toMatchObject({
          code: "rejected",
          message: expect.stringContaining('already has a live Thread named "winner"'),
        });
      }
    }).pipe(Effect.scoped),
  );
});

describe("regent archive", () => {
  it.effect("frees the name, keeps the Thread readable by id, and refuses later changes", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      const created = accepted(yield* regent.create({ cwd: fixture.alpha, name: "dev" }));

      const archived = accepted(yield* regent.dispatch("thread.archive", {}, created.id));
      const again = refusal(yield* regent.dispatch("thread.archive", {}, created.id));
      const rename = refusal(yield* regent.dispatch("thread.rename", { name: "x" }, created.id));
      const reused = accepted(yield* regent.create({ cwd: fixture.alpha, name: "dev" }));
      const shown = accepted(yield* regent.query("thread.show", { ref: created.id }));
      const live = yield* regent.query("thread.list", { cwd: fixture.alpha });
      const withArchived = yield* regent.query("thread.list", {
        cwd: fixture.alpha,
        archived: true,
      });

      expect(archived.result.archived).toEqual([
        expect.objectContaining({ id: created.id, archivedAt: expect.any(String) }),
      ]);
      expect(archived.result.failedMessages).toEqual([]);
      expect(again.error.message).toContain("already archived");
      expect(rename.error.message).toContain("archived and cannot be renamed");
      expect(reused).toMatchObject({ name: "dev" });
      expect(reused.id).not.toBe(created.id);
      expect(shown).toMatchObject({ id: created.id, name: "dev", archivedAt: expect.any(String) });
      expect(accepted(live).threads.map((thread) => thread.id)).toEqual([reused.id]);
      expect(accepted(withArchived).threads.map((thread) => thread.id)).toEqual([
        created.id,
        reused.id,
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("regent list and show", () => {
  it.effect("list defaults to the current project; --all lists every project", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      yield* regent.create({ cwd: fixture.alpha });
      yield* regent.create({ cwd: fixture.beta });

      const inAlpha = accepted(yield* regent.query("thread.list", { cwd: fixture.alpha }));
      const all = accepted(yield* regent.query("thread.list", { cwd: fixture.alpha, all: true }));
      const outside = accepted(yield* regent.query("thread.list", { cwd: fixture.outside }));

      expect(inAlpha.project).toBe("alpha");
      expect(names(inAlpha)).toEqual(["alpha:general-1"]);
      expect(all.project).toBeNull();
      expect(names(all)).toEqual(["alpha:general-1", "beta:general-1"]);
      expect(names(outside)).toEqual(["alpha:general-1", "beta:general-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("show prints the record, harness session, lease, recent turns, and Messages", () =>
    Effect.gen(function* () {
      const { fixture, regent } = yield* setup;
      yield* regent.create({ cwd: fixture.alpha });
      const shown = yield* regent.query("thread.show", { ref: "general-1", cwd: fixture.alpha });
      expect(shown).toMatchObject({
        name: "general-1",
        project: "alpha",
        session: { current: null, superseded: [] },
        lease: null,
        recentTurns: [],
        recentMessages: [],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("Threads survive a daemon restart", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const stateDir = yield* tempStateDir;
      const created = accepted(
        yield* Effect.scoped(
          boot(fixture, stateDir).pipe(
            Effect.flatMap((regent) => regent.create({ cwd: fixture.alpha })),
          ),
        ),
      );

      const regent = yield* boot(fixture, stateDir);
      const shown = accepted(
        yield* regent.query("thread.show", {
          ref: "general-1",
          cwd: fixture.alpha,
        }),
      );
      expect(shown.id).toBe(created.id);
    }).pipe(Effect.scoped),
  );
});
