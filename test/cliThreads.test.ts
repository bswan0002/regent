/**
 * The Thread commands, `regent tui`, `regent create` with several targets, and the user's attention
 * and inbox, run in-process against a world's daemon (`cliInProcess.ts`). They spawn nothing.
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
  it.effect("default to the project of the cwd and print JSON with --json", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { run, json } = makeCli(world);
      const cwd = world.dir("demo/sub");
      const at = { cwd };

      const { thread: created } = yield* json(["create"], at);
      expect(created).toMatchObject({ project: "demo", name: "general-1", model: "opus" });
      expect(yield* json(["list"], at)).toMatchObject({
        project: "demo",
        threads: [{ id: created.id }],
        problems: [],
      });
      expect(yield* json(["show", "general-1"], at)).toMatchObject({ id: created.id, lease: null });
      expect(yield* json(["budget", "general-1"], at)).toEqual({
        thread: "demo:general-1",
        threadId: created.id,
        left: 20,
        budget: 20,
        held: 0,
      });
      expect(yield* json(["budget", "general-1", "--reset"], at)).toEqual({
        thread: "demo:general-1",
        threadId: created.id,
        left: 20,
        released: 0,
      });
      expect(yield* json(["rename", "demo:general-1", "lead"], at)).toMatchObject({
        id: created.id,
        name: "lead",
      });
      expect(yield* json(["archive", "lead"], at)).toMatchObject({
        archived: [{ id: created.id, archivedAt: expect.any(String) }],
      });

      expect(yield* run(["show", "leda"], at)).toEqual({
        code: 1,
        stdout: "",
        stderr: 'regent: No live Thread named "leda" in project "demo".\n',
      });
    }).pipe(Effect.scoped),
  );
});

describe("regent and a Thread's effort (#808)", () => {
  it.effect("sets it with new and set, shows it only when set, and clears it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { run } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      const line = (text: string, prefix: string) =>
        text.split("\n").find((each) => each.startsWith(prefix));

      const plain = yield* run(["create", "--name", "plain"], at);
      expect(plain.stdout).toContain("claude, model opus, permission mode auto.");
      expect(line((yield* run(["show", "plain"], at)).stdout, "  effort")).toBeUndefined();

      const deep = yield* run(["create", "--name", "deep", "--effort", "high"], at);
      expect(deep.stdout).toContain("claude, model opus, effort high, permission mode auto.");
      expect(line((yield* run(["show", "deep"], at)).stdout, "  effort")).toBe(
        "  effort           high",
      );

      expect((yield* run(["set", "--effort", "medium", "plain"], at)).stdout).toBe(
        "demo:plain: effort claude's default -> medium.\n",
      );
      expect((yield* run(["set", "--effort", "max", "deep"], at)).stdout).toBe(
        "demo:deep: effort high -> max.\n",
      );
      expect((yield* run(["set", "--clear-effort", "deep"], at)).stdout).toBe(
        "demo:deep: effort max -> claude's default.\n",
      );
      expect(yield* run(["set", "--effort", "low", "--clear-effort", "deep"], at)).toMatchObject({
        code: 1,
        stderr: "regent: Pass --effort or --clear-effort, not both.\n",
      });
      expect((yield* run(["create", "--effort", "hgih"], at)).stderr).toBe(
        'regent: The claude harness takes effort low, medium, high, xhigh, or max, not "hgih".\n',
      );
    }).pipe(Effect.scoped),
  );
});

describe("regent set --harness", () => {
  it.effect("says which harness the Thread changes to, and show names its new harness (#851)", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { run } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      yield* run(["create", "--name", "lead"], at);
      expect(
        (yield* run(
          ["set", "lead", "--harness", "pi", "--model", "openai-codex/gpt-6.3-astra:medium"],
          at,
        )).stdout,
      ).toBe(
        "demo:lead: changing harness from claude to pi (openai-codex/gpt-6.3-astra:medium).\npi has no permission prompts, so it records permission mode auto but does not enforce it.\n",
      );
      yield* world.drain();
      expect((yield* run(["show", "lead"], at)).stdout).toContain(
        "openai-codex/gpt-6.3-astra:medium",
      );
      expect((yield* run(["set", "lead", "--brief", "--model", "x"], at)).stderr).toContain(
        "--brief goes with a change of harness",
      );
    }).pipe(Effect.scoped),
  );
});

describe("regent exit codes", () => {
  it.effect("exit 2 when archive --if-idle leaves a busy Thread live, after printing why", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { run, json } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      const { thread: created } = yield* json(["create", "--name", "busy", "Start."], at);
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
      expect(asText.stdout).toMatch(/^Left demo:busy \(\S+\) live: it has work outstanding\.\n/);
    }).pipe(Effect.scoped),
  );

  it.effect("exit 2 when detach keeps a TUI the user opened, after printing why", () =>
    Effect.gen(function* () {
      const {
        attachRunning,
        child,
        asParent,
        alpha,
        world: { root, stateDir },
      } = yield* setupFamily();
      yield* attachRunning(child.id);
      const { run } = makeCli({ root, stateDir });
      // The parent agent's shell: it detaches any Thread, but not a TUI the user opened (#566).
      const shell = {
        env: {
          REGENT_THREAD: asParent.threadId,
          REGENT_TOKEN: asParent.token,
          PI_SESSION_FILE: asParent.session,
        },
        cwd: alpha,
      };
      const thread = `alpha:${child.name}`;
      const reason = `you opened ${thread}'s TUI, so an agent cannot close it without --force.`;

      const asJson = yield* run(["detach", child.id, "--json"], shell);
      expect(asJson).toMatchObject({ code: 2, stderr: "" });
      expect(JSON.parse(asJson.stdout)).toEqual({ outcome: "kept", thread, reason });
      expect(yield* run(["detach", child.id], shell)).toEqual({
        code: 2,
        stdout: `Left ${thread}'s TUI open: ${reason}\n`,
        stderr: "",
      });
    }).pipe(Effect.scoped),
  );
});

describe("regent outside every project's directories", () => {
  it.effect(
    "makes a Thread with no project there, finds it as :name, and refuses ~/name even when the shell expands ~",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ projects: { demo: OPUS } });
        const { run } = makeCli(world);
        const home = world.dir("home");
        const scratch = world.dir("scratch");
        // The daemon keeps the cwd with its symlinks resolved, as macOS's temp directory has.
        const runsIn = NodeFS.realpathSync(scratch);
        const env = { HOME: home };

        const created = yield* run(["create", "--name", "scratch", "--model", "opus"], {
          env,
          cwd: scratch,
        });
        expect(created.stderr).toBe("");
        expect(created.stdout.split("\n")[1]).toBe(
          `It belongs to no project, so only global roles, limits, and hooks apply, and it runs in ${runsIn} for life.`,
        );

        const list = yield* run(["list"], { env, cwd: scratch });
        expect(list.stdout.split("\n")[1]).toMatch(/^scratch\s+~\s+claude\s/);

        // An unquoted ~/scratch, the address before #750, reaches regent as $HOME/scratch.
        const demo = world.dir("demo");
        const old = yield* run(["show", NodePath.join(home, "scratch")], { env, cwd: demo });
        expect(old.stderr).toContain('"~/scratch" is the old address form. Use ":scratch".');
        const shown = yield* run(["show", ":scratch"], { env, cwd: demo });
        expect(shown.stderr).toBe("");
        expect(shown.stdout).toContain("Thread :scratch\n");
        expect(shown.stdout).toContain("  Project          none\n");
        expect(shown.stdout).toContain(`  cwd              ${runsIn}\n`);

        const empty = yield* run(["list", "--project", home], { env, cwd: demo });
        expect(empty.stdout).toMatch(/^NAME\s+PROJECT/);
      }).pipe(Effect.scoped),
  );
});

describe("regent tui", () => {
  it.effect(
    "shows the project of the cwd, --project's, or with --all or outside any project, every one",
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
              threads: fleet.threads.map((t) => `${t.project}:${t.name}`),
            }),
          );
        const demo = world.dir("demo");
        yield* json(["create", "--name", "ours"], { cwd: demo });
        yield* json(["create", "--name", "theirs", "--project", "other"], { cwd: demo });

        expect(yield* shown([], demo)).toEqual({ project: "demo", threads: ["demo:ours"] });
        expect(yield* shown(["--project", "other"], demo)).toEqual({
          project: "other",
          threads: ["other:theirs"],
        });
        const every = { project: null, threads: ["demo:ours", "other:theirs"] };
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

describe("regent create with several targets", () => {
  /** A project, and `regent create ... --json` in it, expected to fail: its message. */
  const createProject = Effect.gen(function* () {
    const world = yield* makeWorld({ projects: { demo: OPUS } });
    const { run } = makeCli(world);
    const cwd = world.dir("demo");
    const fail = (args: ReadonlyArray<string>, stdin?: string) =>
      Effect.map(
        run(["create", ...args, "--json"], {
          cwd,
          ...(stdin === undefined ? {} : { stdin }),
        }),
        (result) => {
          expect(result.code).toBe(1);
          return (JSON.parse(result.stdout) as { error: { message: string } }).error.message;
        },
      );
    return { root: world.root, fail };
  });

  it.effect("checks the tasks and a --targets file before it asks the daemon", () =>
    Effect.gen(function* () {
      const { root, fail } = yield* createProject;
      const bad = NodePath.join(root, "bad.json");
      NodeFS.writeFileSync(bad, "[{");
      expect(yield* fail(["--targets", bad])).toContain(`--targets ${bad} is not JSON`);
      const targets = NodePath.join(root, "targets.json");
      NodeFS.writeFileSync(
        targets,
        JSON.stringify([{ task: "One." }, { overrides: { colour: "red" } }]),
      );
      expect(yield* fail(["--targets", targets])).toBe(
        "targets[1] cannot override colour. Overridable fields: harness, model, effort, permission_mode, layout (if the role allows them).",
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
      // stdin is one text: the targets, or a single task.
      expect(yield* fail(["--targets", "-"], "[{")).toContain("--targets - is not JSON");
      expect(yield* fail(["--targets", "-", "-"], "[]")).toBe(
        "--targets - and a task of - both read stdin, which holds one. Give the targets in a file, or the task as text.",
      );
      expect(yield* fail(["-", "Two."], "One.")).toBe(
        "A task of - is read from stdin, so it must be the only task.",
      );
    }).pipe(Effect.scoped),
  );

  // The daemon names the target that fails a check, so each task reached it as a target.
  it.effect("sends several tasks, or a --targets file, to the daemon as targets", () =>
    Effect.gen(function* () {
      const { root, fail } = yield* createProject;
      expect(yield* fail(["--name", "x", "One.", "Two."])).toBe(
        "name names one child. Give each target its own name instead.",
      );
      expect(yield* fail(["One.", "Two.", "--role", "nobody", "--wake", "each"])).toMatch(
        /^targets\[0\]: No role/,
      );
      const targets = NodePath.join(root, "targets.json");
      NodeFS.writeFileSync(
        targets,
        JSON.stringify([{ task: "One." }, { task: "Two.", name: "two", role: "nobody" }]),
      );
      expect(yield* fail(["--targets", targets, "--wake", "all"])).toMatch(
        /^targets\[1\] \("two"\): No role/,
      );
    }).pipe(Effect.scoped),
  );
});

describe("regent text given as -", () => {
  it.effect("reads a task or a Message from stdin, in full, for create and send", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { json } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      const first = yield* json(["create", "--name", "first", "-"], { ...at, stdin: "a\nb" });
      const prompts = (yield* world.processOf(world.claude, first.thread.id)).prompts;
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("a\nb");

      const { thread: idle } = yield* json(["create", "--name", "idle"], at);
      yield* json(["send", "idle", "-"], { ...at, stdin: "c\n\nd\n" });
      expect((yield* world.processOf(world.claude, idle.id)).prompts).toEqual(["c\n\nd\n"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses empty stdin, and creates nothing", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { run, json } = makeCli(world);
      const at = { cwd: world.dir("demo") };
      const refused = (what: string) => ({
        code: 1,
        stdout: "",
        stderr: `regent: ${what} is -, which reads it from stdin, but stdin is empty.\n`,
      });
      expect(yield* run(["send", "nobody", "-"], at)).toEqual(refused("The Message"));
      expect(yield* run(["create", "-"], { ...at, stdin: " \n" })).toEqual(refused("The task"));
      expect(yield* run(["answer", "q-1", "-"], at)).toEqual(refused("The answer"));
      expect(yield* run(["create", "-"], at)).toEqual(refused("The task"));
      expect((yield* json(["list"], at)).threads).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("creates with a single task read from stdin", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { demo: OPUS } });
      const { json } = makeCli(world);
      const created = yield* json(["create", "-"], {
        cwd: world.dir("demo"),
        stdin: "Fix it.\n\n- one\n- two",
      });
      const process = yield* world.processOf(world.claude, created.thread.id);
      expect(process.prompts).toHaveLength(1);
      expect(process.prompts[0]).toContain("Fix it.\n\n- one\n- two");
    }).pipe(Effect.scoped),
  );
});

describe("regent inbox", () => {
  it.effect("show nothing needs the user on a new daemon", () =>
    Effect.gen(function* () {
      const { run, json } = makeCli(yield* makeWorld());
      expect(yield* json(["inbox"])).toEqual({ items: [] });
      expect((yield* run(["attention"])).code).not.toBe(0);
      expect((yield* run(["inbox"])).stdout).toBe("Your inbox is empty.\n");
    }).pipe(Effect.scoped),
  );
});
