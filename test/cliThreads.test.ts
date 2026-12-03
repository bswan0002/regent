/**
 * The Thread commands, `regent tui`, `regent delegate` with several targets, and Ben's attention
 * and Inbox, run in-process against a world's Daemon (`cliInProcess.ts`). They spawn nothing.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes real --targets files for the CLI to read.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { setupFamily } from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { makeWorld } from "./world.ts";

const OPUS = `[defaults]\nmodel = "opus"\n`;

describe("regent Thread commands", () => {
  it.effect("default to the Project of the cwd and print JSON with --json", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { run, json } = makeCli(world);
      const cwd = world.dir("demo/sub");
      const at = { cwd };

      const created = yield* json(["new"], at);
      expect(created).toMatchObject({ project: "demo", name: "claude-1", model: "opus" });
      expect(yield* json(["list"], at)).toMatchObject({
        project: "demo",
        threads: [{ id: created.id }],
        problems: [],
      });
      expect(yield* json(["show", "claude-1"], at)).toMatchObject({ id: created.id, lease: null });
      expect(yield* json(["budget", "claude-1"], at)).toEqual({
        thread: "demo/claude-1",
        threadId: created.id,
        left: 20,
        budget: 20,
        held: 0,
      });
      expect(yield* json(["budget", "claude-1", "--reset"], at)).toEqual({
        thread: "demo/claude-1",
        threadId: created.id,
        left: 20,
        released: 0,
      });
      expect(yield* json(["rename", "demo/claude-1", "lead"], at)).toMatchObject({
        id: created.id,
        name: "lead",
      });
      expect(yield* json(["archive", "lead"], at)).toMatchObject({
        archived: [{ id: created.id, archivedAt: expect.any(String) }],
      });

      expect(yield* run(["show", "leda"], at)).toEqual({
        code: 1,
        stdout: "",
        stderr: 'regent: No live Thread named "leda" in Project "demo".\n',
      });
    }).pipe(Effect.scoped),
  );
});

describe("regent exit codes", () => {
  it.effect("exit 2 when archive --if-idle leaves a busy Thread live, after printing why", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { run, json } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      const created = yield* json(["new", "--name", "busy", "Start."], at);
      // Claude's fake process starts a turn on its prompt, and the turn runs until told to end.
      const process = yield* world.processOf(world.claude, created.id);
      expect(process.prompts).toHaveLength(1);
      yield* process.handled;
      yield* world.drain();

      const asJson = yield* run(["archive", "busy", "--if-idle", "--json"], at);
      expect(asJson).toMatchObject({ code: 2, stderr: "" });
      expect(JSON.parse(asJson.stdout)).toMatchObject({ outcome: "busy" });
      const asText = yield* run(["archive", "busy", "--if-idle"], at);
      expect(asText).toMatchObject({ code: 2, stderr: "" });
      expect(asText.stdout).toMatch(/^Left demo\/busy \(\S+\) live: it has work outstanding\.\n/);
    }).pipe(Effect.scoped),
  );

  it.effect("exit 2 when detach keeps a TUI Ben opened, after printing why", () =>
    Effect.gen(function* () {
      const fixture = yield* setupFamily();
      const { attachRunning, child, asParent } = fixture;
      yield* attachRunning(child.id);
      const { run } = makeCli(fixture.dirs);
      // The Parent agent's shell: it may Detach its Child, but not a TUI Ben opened.
      const shell = {
        env: {
          REGENT_THREAD: asParent.threadId,
          REGENT_TOKEN: asParent.token,
          PI_SESSION_FILE: asParent.session,
        },
        cwd: fixture.alpha,
      };
      const name = `alpha/${child.name}`;
      const reason = `you opened ${name}'s TUI, so an agent cannot close it.`;

      const asJson = yield* run(["detach", child.id, "--json"], shell);
      expect(asJson).toMatchObject({ code: 2, stderr: "" });
      expect(JSON.parse(asJson.stdout)).toEqual({ outcome: "kept", thread: name, reason });
      expect(yield* run(["detach", child.id], shell)).toEqual({
        code: 2,
        stdout: `Left ${name}'s TUI open: ${reason}\n`,
        stderr: "",
      });
    }).pipe(Effect.scoped),
  );
});

describe("regent outside every Project's directories", () => {
  it.effect(
    "makes a Thread with no Project there, and finds it as ~/name even when the shell expands ~",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { demo: OPUS } });
        const { run } = makeCli(world);
        const home = world.dir("home");
        const scratch = world.dir("scratch");
        // The Daemon keeps the cwd with its symlinks resolved, as macOS's temp directory has.
        const runsIn = NodeFS.realpathSync(scratch);
        const env = { HOME: home };

        const created = yield* run(["new", "--name", "scratch", "--model", "opus"], {
          env,
          cwd: scratch,
        });
        expect(created.stderr).toBe("");
        expect(created.stdout.split("\n")[1]).toBe(
          `It belongs to no Project, so only global Roles, limits, and Hooks apply, and it runs in ${runsIn} for life.`,
        );

        const list = yield* run(["list"], { env, cwd: scratch });
        expect(list.stdout.split("\n")[1]).toMatch(/^scratch\s+~\s+claude\s/);

        // An unquoted ~/scratch reaches regent as $HOME/scratch.
        const demo = world.dir("demo");
        const shown = yield* run(["show", NodePath.join(home, "scratch")], { env, cwd: demo });
        expect(shown.stderr).toBe("");
        expect(shown.stdout).toContain("Thread ~/scratch\n");
        expect(shown.stdout).toContain("  Project          none\n");
        expect(shown.stdout).toContain(`  cwd              ${runsIn}\n`);

        const empty = yield* run(["list", "--project", home], { env, cwd: demo });
        expect(empty.stdout).toMatch(/^NAME\s+PROJECT/);
      }).pipe(Effect.scoped),
  );
});

describe("regent tui", () => {
  it.effect(
    "shows the Project of the cwd, --project's, or with --all or outside any Project, every one",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { demo: OPUS, other: OPUS } });
        const { run, json } = makeCli(world);
        const shown = (args: ReadonlyArray<string>, cwd: string) =>
          Effect.map(
            json(["tui", ...args], { cwd }),
            (fleet: {
              project: string | null;
              threads: ReadonlyArray<{ project: string; name: string }>;
            }) => ({
              project: fleet.project,
              threads: fleet.threads.map((t) => `${t.project}/${t.name}`),
            }),
          );
        const demo = world.dir("demo");
        yield* json(["new", "--name", "ours"], { cwd: demo });
        yield* json(["new", "--name", "theirs", "--project", "other"], { cwd: demo });

        expect(yield* shown([], demo)).toEqual({ project: "demo", threads: ["demo/ours"] });
        expect(yield* shown(["--project", "other"], demo)).toEqual({
          project: "other",
          threads: ["other/theirs"],
        });
        const every = { project: null, threads: ["demo/ours", "other/theirs"] };
        expect(yield* shown(["--all"], demo)).toEqual(every);
        expect(yield* shown([], world.root)).toEqual(every);

        const unknown = yield* run(["tui", "--project", "nope", "--json"], { cwd: demo });
        expect(unknown.code).toBe(1);
        expect(JSON.parse(unknown.stdout).error.message).toContain('"nope"');
      }).pipe(Effect.scoped),
  );

  it.effect("prints --json in an agent's shell", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const { run } = makeCli(world);
      const agent = { env: { REGENT_THREAD: "thread-1", REGENT_TOKEN: "token" } };
      const json = yield* run(["tui", "--json"], agent);
      expect(json.stderr).toBe("");
      expect(JSON.parse(json.stdout)).toEqual({ project: null, threads: [], attention: [] });
    }).pipe(Effect.scoped),
  );
});

describe("regent delegate with several targets", () => {
  /** A Project, and `regent delegate ... --json` in it, expected to fail: its message. */
  const delegateProject = Effect.gen(function* () {
    const world = yield* makeWorld({ projects: { demo: OPUS } });
    const { run } = makeCli(world);
    const cwd = world.dir("demo");
    const fail = (args: ReadonlyArray<string>) =>
      Effect.map(run(["delegate", ...args, "--json"], { cwd }), (result) => {
        expect(result.code).toBe(1);
        return (JSON.parse(result.stdout) as { error: { message: string } }).error.message;
      });
    return { root: world.root, fail };
  });

  it.effect("checks the tasks and a --targets file before it asks the Daemon", () =>
    Effect.gen(function* () {
      const { root, fail } = yield* delegateProject;
      expect(yield* fail([])).toBe("Give a task, or --targets.");
      const bad = NodePath.join(root, "bad.json");
      NodeFS.writeFileSync(bad, "[{");
      expect(yield* fail(["--targets", bad])).toContain(`--targets ${bad} is not JSON`);
      const targets = NodePath.join(root, "targets.json");
      NodeFS.writeFileSync(
        targets,
        JSON.stringify([{ task: "One." }, { overrides: { colour: "red" } }]),
      );
      expect(yield* fail(["--targets", targets])).toBe(
        "targets[1] cannot override colour. Overridable fields: harness, model, permission_mode, layout (if the Role allows them).",
      );
      NodeFS.writeFileSync(targets, JSON.stringify([{ task: "One." }]));
      expect(yield* fail(["--targets", targets, "One.", "Two."])).toBe(
        "Give the targets either as tasks or in --targets, not both.",
      );
      // A relative path is the shell's cwd's, not this process's.
      NodeFS.writeFileSync(NodePath.join(root, "demo", "local.json"), "[{");
      expect(yield* fail(["--targets", "local.json"])).toContain(
        "--targets local.json is not JSON",
      );
    }).pipe(Effect.scoped),
  );

  // The Daemon names the target that fails a check, so each task reached it as a target.
  it.effect("sends several tasks, or a --targets file, to the Daemon as targets", () =>
    Effect.gen(function* () {
      const { root, fail } = yield* delegateProject;
      expect(yield* fail(["--name", "x", "One.", "Two."])).toBe(
        "name names one Child. Give each target its own name instead.",
      );
      expect(yield* fail(["One.", "Two.", "--role", "nobody", "--wake", "each"])).toMatch(
        /^targets\[0\]: No Role/,
      );
      const targets = NodePath.join(root, "targets.json");
      NodeFS.writeFileSync(
        targets,
        JSON.stringify([{ task: "One." }, { task: "Two.", name: "two", role: "nobody" }]),
      );
      expect(yield* fail(["--targets", targets, "--wake", "all"])).toMatch(
        /^targets\[1\] \("two"\): No Role/,
      );
    }).pipe(Effect.scoped),
  );
});

describe("regent attention and inbox", () => {
  it.effect("show nothing needs Ben on a new Daemon", () =>
    Effect.gen(function* () {
      const { run, json } = makeCli(yield* makeWorld());
      expect(yield* json(["attention"])).toEqual({ items: [] });
      expect((yield* run(["attention"])).stdout).toBe("Nothing needs your attention.\n");
      expect(yield* json(["inbox"])).toEqual({ messages: [] });
      expect((yield* run(["inbox"])).stdout).toBe("Your Inbox is empty.\n");
    }).pipe(Effect.scoped),
  );
});
