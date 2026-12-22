/**
 * `regent project add`, `regent project list`, and `regent init` (#478), run in-process
 * (`cliInProcess.ts`) against a temporary config directory, home, and PATH. `claude` on that PATH
 * is a fake that records its arguments, so `init`'s plugin step never touches Claude Code.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds projects, repos, and fake commands in temporary directories.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import { pluginStep } from "../src/cli/project.ts";
import { findOnPath, type DoctorHost } from "../src/doctor/probe.ts";
import { BUILT_IN_HARNESSES } from "../src/harness/builtIn.ts";
import { HOOK_CREDENTIAL_VARIABLE } from "../src/hooks/HookRuns.ts";
import { makeCli } from "./cliInProcess.ts";
import { gitIn, initRepo } from "./createFixture.ts";
import { tempStateDir } from "./harness.ts";

const write = (path: string, content: string, mode?: number) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, mode === undefined ? undefined : { mode });
};

/**
 * A temporary machine: a home, a config directory, a PATH with a fake `claude` and a broken `rex`,
 * and the CLI.
 */
const machine = Effect.gen(function* () {
  const root = NodeFS.realpathSync(yield* tempStateDir);
  const stateDir = yield* tempStateDir;
  const home = NodePath.join(root, "home");
  const bin = NodePath.join(root, "bin");
  const configDir = NodePath.join(root, "config");
  const claudeLog = NodePath.join(root, "claude.log");
  NodeFS.mkdirSync(home, { recursive: true });
  // Records every call; `--version` answers as Claude Code does.
  write(
    NodePath.join(bin, "claude"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${claudeLog}'\n[ "$1" = "--version" ] && echo "2.1.336 (Claude Code)"\nexit 0\n`,
    0o755,
  );
  // The caller owns PATH, including the git that discovers the root.
  NodeFS.symlinkSync(findOnPath("git", process.env)!, NodePath.join(bin, "git"));
  // A Rex that cannot run, so doctor fails it whether or not this host has the Rex app (#534).
  write(NodePath.join(bin, "rex"), "#!/bin/sh\necho 'rex: broken' >&2\nexit 1\n", 0o755);
  const cli = makeCli({ root, stateDir });
  const env = { HOME: home, PATH: bin, REGENT_CONFIG_DIR: configDir };
  /** A directory outside the home, made now. */
  const dir = (...parts: ReadonlyArray<string>) => {
    const path = NodePath.join(root, ...parts);
    NodeFS.mkdirSync(path, { recursive: true });
    return path;
  };
  const projectFile = (name: string) => NodePath.join(configDir, "projects", `${name}.toml`);
  const readProject = (name: string) => NodeFS.readFileSync(projectFile(name), "utf8");
  const claudeCalls = () =>
    NodeFS.existsSync(claudeLog) ? NodeFS.readFileSync(claudeLog, "utf8").trim().split("\n") : [];
  return {
    root,
    home,
    configDir,
    dir,
    projectFile,
    readProject,
    claudeCalls,
    writeProject: (name: string, text: string) => write(projectFile(name), text),
    run: (args: ReadonlyArray<string>, cwd: string, terminal?: Terminal.Terminal) =>
      cli.run(args, { env, cwd, ...(terminal === undefined ? {} : { terminal }) }),
    runAs: (args: ReadonlyArray<string>, cwd: string, extra: Record<string, string>) =>
      cli.run(args, { env: { ...env, ...extra }, cwd }),
  };
});

/** One keypress: a key by name, such as `enter` or `down`, with Ctrl or not, or typed text. */
type Key = { readonly key: string; readonly ctrl?: boolean } | string;

/**
 * A terminal that answers with `keys`, in order, then ends its input, so a question beyond them
 * quits. `shown` holds what the prompts displayed, without colour.
 */
const scriptedTerminal = (keys: ReadonlyArray<Key>) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
    for (const key of keys) {
      yield* Queue.offer(
        input,
        typeof key === "string"
          ? { input: Option.some(key), key: { name: key, ctrl: false, meta: false, shift: false } }
          : {
              input: Option.none(),
              key: { name: key.key, ctrl: key.ctrl ?? false, meta: false, shift: false },
            },
      );
    }
    yield* Queue.end(input);
    const shown: Array<string> = [];
    const terminal = Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Queue.unbounded<Terminal.Size, Cause.Done>(),
      readInput: Effect.succeed(input),
      readLine: Effect.die(new Error("prompts read keys, not lines")),
      display: (text) =>
        Effect.sync(() => {
          shown.push(text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ""));
        }),
    });
    return { terminal, shown: () => shown.join("") };
  });

const ENTER = { key: "enter" };
const DOWN = { key: "down" };
const CLEAR = { key: "u", ctrl: true };

describe("regent project add", () => {
  it.live("adds the cwd's git repository, from a subdirectory, as a minimal file", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const repo = NodePath.join(m.dir("code"), "demo");
      initRepo(repo);
      const run = yield* m.run(["project", "add"], m.dir("code", "demo", "src"));
      expect(run.stderr).toBe("");
      expect(run.code).toBe(0);
      expect(m.readProject("demo")).toBe(`root = "${repo}"\n`);
      expect(run.stdout).toContain(
        `Added project demo at ${repo}: wrote ${m.projectFile("demo")}.`,
      );
      expect(run.stdout).toContain("https://regent.benswanson.dev/reference/config");
    }),
  );

  it.live("redirects a linked worktree to its main checkout, with a note", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const repo = NodePath.join(m.dir("code"), "demo");
      initRepo(repo);
      const worktree = NodePath.join(m.root, "code", "demo.feature");
      gitIn(repo, "worktree", "add", "-q", "-b", "feature", worktree);
      const run = yield* m.run(["project", "add", "--json"], worktree);
      expect(JSON.parse(run.stdout)).toMatchObject({ name: "demo", root: repo, worktree });
      const human = yield* m.run(["project", "add", "--name", "other"], worktree);
      expect(human.stderr).toBe(`regent: ${repo} is already project demo.\n`);
    }),
  );

  it.live("takes the cwd outside git, and an explicit dir as given, with no climb", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const plain = m.dir("plain");
      expect((yield* m.run(["project", "add"], plain)).code).toBe(0);
      expect(m.readProject("plain")).toBe(`root = "${plain}"\n`);

      const repo = NodePath.join(m.dir("code"), "mono");
      initRepo(repo);
      m.dir("code", "mono", "packages", "web");
      expect((yield* m.run(["project", "add"], repo)).code).toBe(0);
      const run = yield* m.run(["project", "add", "packages/web", "--name", "web"], repo);
      expect(run.code).toBe(0);
      expect(m.readProject("web")).toBe(`root = "${NodePath.join(repo, "packages", "web")}"\n`);
      expect(run.stdout).toContain(
        `${NodePath.join(repo, "packages", "web")} is inside project mono`,
      );

      const missing = yield* m.run(["project", "add", "nowhere"], repo);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toBe("regent: nowhere is not an existing directory.\n");
    }),
  );

  it.live("writes the root in ~/ form under home, and only the defaults given", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const demo = NodePath.join(m.home, "code", "demo");
      NodeFS.mkdirSync(demo, { recursive: true });
      const run = yield* m.run(
        ["project", "add", "--model", "sonnet", "--permission-mode", "acceptEdits"],
        demo,
      );
      expect(run.code).toBe(0);
      expect(m.readProject("demo")).toBe(
        'root = "~/code/demo"\n\n[defaults]\nmodel = "sonnet"\npermission_mode = "acceptEdits"\n',
      );
    }),
  );

  it.live("refuses a taken name, a claimed root, a disabled project's root, and ~ or /", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const app = m.dir("app");
      const repo = m.dir("app-api");
      m.writeProject("app", `root = "${app}"\nrepos = [".", "${repo}"]\n`);
      const broken = m.dir("broken");
      m.writeProject("broken", `root = "${broken}"\nbogus = 1\n`);
      const fresh = m.dir("fresh");
      const refused = (args: ReadonlyArray<string>, cwd: string) =>
        Effect.map(m.run(["project", "add", ...args], cwd), (run) => {
          expect(run.code).toBe(1);
          return run.stderr;
        });
      expect(yield* refused(["--name", "app"], fresh)).toBe(
        `regent: Project app already exists: ${m.projectFile("app")}.\n`,
      );
      expect(yield* refused(["--name", "x"], app)).toBe(`regent: ${app} is already project app.\n`);
      expect(yield* refused([], repo)).toBe(`regent: ${repo} is already project app.\n`);
      expect(yield* refused(["--name", "y"], broken)).toBe(
        `regent: ${broken} is already project broken.\n`,
      );
      expect(yield* refused(["--name", "home"], m.home)).toMatch(
        /cannot be a project's root: every directory below it/,
      );
      expect(yield* refused(["/", "--name", "slash"], fresh)).toMatch(
        /^regent: \/ cannot be a project's root/,
      );
      expect(yield* refused(["--name", "has space"], fresh)).toMatch(/is not a valid project name/);
      expect(NodeFS.readdirSync(NodePath.join(m.configDir, "projects")).toSorted()).toEqual([
        "app.toml",
        "broken.toml",
      ]);
    }),
  );

  it.live("says which project Threads belong to when roots nest", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const inner = m.dir("outer", "inner");
      m.writeProject("inner", `root = "${inner}"\n`);
      const run = yield* m.run(["project", "add"], m.dir("outer"));
      expect(run.code).toBe(0);
      expect(run.stdout).toContain(
        `Project inner (${inner}) is inside ${m.dir("outer")}; Threads started there still belong to inner, since the deepest root wins.`,
      );
    }),
  );

  // ADR-0020: an agent declares a project as the user does.
  it.live("runs in an agent's shell", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const run = yield* m.runAs(["project", "add"], m.dir("x"), {
        REGENT_THREAD: "t",
        REGENT_TOKEN: "k",
      });
      expect(run.code, run.stderr).toBe(0);
      expect(NodeFS.existsSync(m.projectFile("x"))).toBe(true);
    }),
  );
});

describe("regent project list", () => {
  it.live("lists projects by name with root, repos above one, and status", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const empty = yield* m.run(["project", "list"], m.root);
      expect(empty.stdout).toMatch(
        /^No projects in .*\. Declare one with `regent project add`\.\n$/,
      );

      const zeta = m.dir("zeta");
      const alpha = m.dir("alpha");
      const api = m.dir("alpha-api");
      const broken = m.dir("broken");
      m.writeProject("zeta", `root = "${zeta}"\n`);
      m.writeProject("alpha", `root = "${alpha}"\nrepos = [".", "${api}"]\n`);
      m.writeProject("broken", `root = "${broken}"\nbogus = 1\n`);
      const run = yield* m.runAs(["project", "list"], m.root, {
        REGENT_THREAD: "t",
        REGENT_TOKEN: "k",
        CLAUDE_CODE_SESSION_ID: "s",
      });
      expect(run.code).toBe(0);
      const lines = run.stdout.trimEnd().split("\n");
      expect(lines[0]).toMatch(/^NAME\s+ROOT\s+REPOS\s+STATUS$/);
      expect(lines[1]).toMatch(new RegExp(`^alpha\\s+${alpha}\\s+2\\s+ok$`));
      expect(lines[2]).toMatch(
        new RegExp(`^broken\\s+${broken}\\s+disabled: ${m.projectFile("broken")}: .+$`),
      );
      expect(lines[3]).toMatch(new RegExp(`^zeta\\s+${zeta}\\s+ok$`));

      const json = JSON.parse((yield* m.run(["project", "list", "--json"], m.root)).stdout);
      expect(json.projects.map((p: { name: string }) => p.name)).toEqual([
        "alpha",
        "broken",
        "zeta",
      ]);
      expect(json.projects[0]).toMatchObject({ status: "ok", root: alpha, repos: [alpha, api] });
      expect(json.projects[1]).toMatchObject({
        status: "disabled",
        root: broken,
        problem: { file: m.projectFile("broken") },
      });
    }),
  );
});

describe("regent init", () => {
  it.live("without a terminal, takes the defaults, installs the plugin, and runs doctor", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const demo = m.dir("code", "demo");
      const run = yield* m.run(["init", "--model", "sonnet"], demo);
      expect(m.readProject("demo")).toBe(`root = "${demo}"\n\n[defaults]\nmodel = "sonnet"\n`);
      const install = m.claudeCalls().filter((call) => call.startsWith("plugin"));
      expect(install).toEqual([
        expect.stringMatching(/^plugin marketplace add .+$/),
        "plugin install regent@regent",
      ]);
      expect(run.stdout).toMatch(
        /^Installing Regent's Claude plugin: claude plugin marketplace add/m,
      );
      // The rest of this machine fails doctor (its Rex is broken), and init exits as doctor does.
      expect(run.stdout).toMatch(/^FAIL {2}rex: /m);
      expect(run.stdout).toMatch(/\n\d+ failed, .*\.\n$/);
      expect(run.code).toBe(1);

      const again = yield* m.run(["init", "--no-plugin"], demo);
      expect(again.stdout).toMatch(
        new RegExp(`^${demo} is already project demo; left its file as is\\.$`, "m"),
      );
      expect(m.claudeCalls().filter((call) => call.startsWith("plugin"))).toHaveLength(2);
    }),
  );

  it.live("with --json, prints one object and asks nothing", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const demo = m.dir("demo");
      const { terminal } = yield* scriptedTerminal([]);
      const run = yield* m.run(
        ["init", "--json", "--no-plugin", "--harness", "pi"],
        demo,
        terminal,
      );
      const out = JSON.parse(run.stdout);
      expect(out.project).toMatchObject({
        outcome: "added",
        name: "demo",
        defaults: { harness: "pi" },
      });
      expect(out.plugin).toEqual({ outcome: "skipped" });
      expect(out.doctor.ok).toBe(false);
      expect(run.code).toBe(1);
      expect(m.claudeCalls().filter((call) => call.startsWith("plugin"))).toEqual([]);
    }),
  );

  it.live("fails on a name another root has, before the plugin and doctor", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      m.writeProject("demo", `root = "${m.dir("elsewhere")}"\n`);
      const run = yield* m.run(["init"], m.dir("demo"));
      expect(run.code).toBe(1);
      expect(run.stderr).toBe(`regent: Project demo already exists: ${m.projectFile("demo")}.\n`);
      expect(run.stdout).toBe("");
      expect(m.claudeCalls()).toEqual([]);
    }),
  );

  it.live("in a terminal, asks for what no flag gave", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const demo = m.dir("demo");
      const { terminal, shown } = yield* scriptedTerminal([
        ENTER, // Add <demo> as a project? yes
        CLEAR, // the name starts as the directory's
        "custom",
        ENTER, // name
        DOWN,
        ENTER, // harness: none, then claude, the only one on PATH
        "opus",
        ENTER, // model
        "n", // install the plugin? no
      ]);
      const run = yield* m.run(["init", "--permission-mode", "plan"], demo, terminal);
      expect(shown()).toContain(`Add ${demo} as a project?`);
      expect(shown()).toContain("Install Regent's Claude plugin into Claude Code?");
      expect(m.readProject("custom")).toBe(
        `root = "${demo}"\n\n[defaults]\nharness = "claude"\nmodel = "opus"\npermission_mode = "plan"\n`,
      );
      expect(run.stdout).toMatch(
        /^Left Regent's Claude plugin uninstalled\. To install it later, run: claude plugin/m,
      );
      expect(m.claudeCalls().filter((call) => call.startsWith("plugin"))).toEqual([]);
    }),
  );

  it.live("in a terminal, asks for another directory, and blanks take the defaults", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const other = m.dir("other");
      const { terminal } = yield* scriptedTerminal([
        "n", // Add <cwd> as a project? no
        other,
        ENTER, // directory
        ENTER, // name: blank takes the directory's
        ENTER, // harness: none
        ENTER, // model: blank writes none
        "y", // install the plugin
      ]);
      const run = yield* m.run(["init"], m.dir("here"), terminal);
      expect(m.readProject("other")).toBe(`root = "${other}"\n`);
      expect(m.claudeCalls().filter((call) => call.startsWith("plugin"))).toHaveLength(2);
      expect(run.code).toBe(1);
    }),
  );

  it.live("with --yes in a terminal, asks nothing", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const { terminal, shown } = yield* scriptedTerminal([]);
      yield* m.run(["init", "-y", "--no-plugin"], m.dir("demo"), terminal);
      expect(shown()).toBe("");
      expect(m.readProject("demo")).toBe(`root = "${m.dir("demo")}"\n`);
    }),
  );

  // A hook may not (ADR-0015); an agent may (ADR-0020).
  it.live("is refused in a hook's shell", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const run = yield* m.runAs(["init"], m.dir("demo"), {
        [HOOK_CREDENTIAL_VARIABLE]: "stale",
      });
      expect(run.code).toBe(1);
      expect(run.stderr).toMatch(/A hook cannot set up Regent/);
      expect(m.claudeCalls()).toEqual([]);
    }),
  );
});

describe("init's plugin step", () => {
  it.live("prints a failing check's fix that has no command, and runs nothing", () =>
    Effect.gen(function* () {
      const m = yield* machine;
      const marker = NodePath.join(m.root, "ran");
      const claude = BUILT_IN_HARNESSES.find((harness) => harness.name === "claude")!;
      // A fix in prose, with a command in backticks that sh must never see.
      const fix = `Update that checkout (\`touch ${marker}\`), or point Claude at this one.`;
      const harness = {
        ...claude,
        doctor: {
          checks: () =>
            Effect.succeed([
              { id: "claude-plugin", status: "fail" as const, summary: "Behind.", fix },
            ]),
        },
      };
      const said: Array<string> = [];
      const host = { env: { PATH: NodePath.join(m.root, "bin") } } as unknown as DoctorHost;
      const step = yield* pluginStep(
        host,
        false,
        (line) => Effect.sync(() => void said.push(line)),
        [harness],
      ).pipe(Effect.provide(NodeServices.layer));
      expect(step).toEqual({ outcome: "manual", fix });
      expect(said).toEqual([`Regent's Claude plugin needs a fix that init does not run: ${fix}`]);
      expect(NodeFS.existsSync(marker)).toBe(false);
    }),
  );
});
