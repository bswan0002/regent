/** Which editor the TUI starts, which file it starts it on, and how it waits. */
// @effect-diagnostics nodeBuiltinImport:off -- Writes config files and fake editors in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { load, loadSettings } from "../src/config/Config.ts";
import { resolveWorkspaceSettings } from "../src/workspaces/workspaceConfig.ts";
import { configFiles } from "../src/tui/configFiles.ts";
import { tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { thread } from "./tuiSample.ts";

/** A config directory, and fake editors that write down what they were started with. */
const setup = (config: string | null, env: NodeJS.ProcessEnv = {}) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const configDir = NodePath.join(dir, "config");
    const bin = NodePath.join(dir, "bin");
    const log = NodePath.join(dir, "log");
    const write = (file: string, text: string, mode = 0o644) => {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, text, { mode });
      return file;
    };
    if (config !== null) write(NodePath.join(configDir, "config.toml"), config);
    const editor = (name: string, then = "") =>
      write(
        NodePath.join(bin, name),
        `#!/bin/sh\nfor arg in "${name}" "$@"; do printf '%s\\n' "$arg"; done >> "${log}.part"\n${then}\nmv "${log}.part" "${log}"\n`,
        0o755,
      );
    const files = configFiles({
      configDir,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, ...env },
    });
    const lent: Array<string> = [];
    const later: Array<string> = [];
    const started = () => NodeFS.existsSync(log);
    return {
      dir,
      configDir,
      files,
      write,
      editor,
      lent,
      later,
      argv: () => NodeFS.readFileSync(log, "utf8").trimEnd().split("\n"),
      ran: waitOutsideDaemon("the fake editor writes its arguments", started),
      open: (path = files.global, purpose: "edit" | "open" = "edit") =>
        Effect.promise(() =>
          files.open(
            { path, purpose },
            async (use) => {
              lent.push("lent");
              try {
                return await use();
              } finally {
                lent.push("back");
              }
            },
            (status) => later.push(status?.text ?? "closed"),
          ),
        ),
    };
  });

describe("the editor", () => {
  it.effect("is tui.editor, then VISUAL unless blank, then EDITOR", () =>
    Effect.gen(function* () {
      for (const [config, env, expected] of [
        ['[tui]\neditor = "mine"\n', { VISUAL: "vis", EDITOR: "ed" }, "mine"],
        ['[tui]\neditor = ["mine"]\n', { VISUAL: "vis", EDITOR: "ed" }, "mine"],
        ["", { VISUAL: "vis", EDITOR: "ed" }, "vis"],
        [null, { VISUAL: "  ", EDITOR: "ed" }, "ed"],
      ] as const) {
        const at = yield* setup(config, env);
        for (const name of ["mine", "vis", "ed"]) at.editor(name);
        expect(yield* at.open()).toBeNull();
        expect(at.argv()).toEqual([expected, at.files.global]);
        expect(at.lent).toEqual(["lent", "back"]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("takes quoted arguments, and evaluates none of them", () =>
    Effect.gen(function* () {
      const quoted = `ed "two words" 'a  "b"' c\\ d $HOME "$(touch NEVER)" ; *`;
      const words = ["two words", 'a  "b"', "c d", "$HOME", "$(touch NEVER)", ";", "*"];
      const env = yield* setup(null, { EDITOR: quoted });
      env.editor("ed");
      expect(yield* env.open()).toBeNull();
      expect(env.argv()).toEqual(["ed", ...words, env.files.global]);
      const config = yield* setup(`[tui]\neditor = ${JSON.stringify(quoted)}\n`);
      config.editor("ed");
      expect(yield* config.open()).toBeNull();
      expect(config.argv()).toEqual(["ed", ...words, config.files.global]);
    }).pipe(Effect.scoped),
  );

  it.effect("says what to set when none is, and which quote is open", () =>
    Effect.gen(function* () {
      const none = yield* setup(null, { VISUAL: "", EDITOR: " " });
      expect(yield* none.open()).toEqual({
        kind: "err",
        text: "No editor is set. Set editor under [tui] in config.toml, or VISUAL or EDITOR.",
      });
      const open = yield* setup(null, { VISUAL: "ed 'x" });
      expect(yield* open.open()).toEqual({
        kind: "err",
        text: "VISUAL has an unfinished quote or escape: ed 'x",
      });
      expect([...none.lent, ...open.lent]).toEqual([]);
      const config = yield* setup('[tui]\neditor = "ed \'x"\n');
      expect(loadSettings(config.configDir)).toMatchObject({
        key: "tui.editor",
        problem: expect.stringContaining("unfinished quote"),
      });
      const blank = yield* setup('[tui]\neditor = "  "\n');
      expect(loadSettings(blank.configDir)).toMatchObject({ key: "tui.editor" });
    }).pipe(Effect.scoped),
  );

  it.effect("finds a relative path beside config.toml, never in the directory it runs in", () =>
    Effect.gen(function* () {
      const at = yield* setup('[tui]\neditor = "./ed --here"\n');
      const settings = loadSettings(at.configDir);
      expect("problem" in settings ? settings : settings.tui.editor).toEqual([
        NodePath.join(at.configDir, "ed"),
        "--here",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("is never taken from a repository or a project file, which refuse the key", () =>
    Effect.gen(function* () {
      const at = yield* setup(null, { EDITOR: "ed" });
      for (const name of ["ed", "evil"]) at.editor(name);
      const repo = NodePath.join(at.dir, "repo");
      const inRepo = at.write(NodePath.join(repo, ".regent.toml"), '[tui]\neditor = "evil"\n');
      const file = NodePath.join(at.configDir, "projects", "regent.toml");
      at.write(file, `root = ${JSON.stringify(repo)}\n`);
      expect(yield* at.open(inRepo)).toBeNull();
      expect(at.argv()).toEqual(["ed", inRepo]);
      const [project] = load(at.configDir).projects;
      expect(resolveWorkspaceSettings(project!)).toEqual({
        problem: expect.stringContaining("tui"),
      });
      at.write(file, `root = ${JSON.stringify(repo)}\n[tui]\neditor = "evil"\n`);
      expect(yield* at.open(file)).toMatchObject({ kind: "err" });
      expect(at.argv()).toEqual(["ed", file]);
    }).pipe(Effect.scoped),
  );

  it.effect("opens a broken config.toml with the last editor it named, and reports the rest", () =>
    Effect.gen(function* () {
      const at = yield* setup('[tui]\neditor = "ed"\n');
      at.editor("ed");
      at.write(at.files.global, "nonsense\n");
      expect(yield* at.open()).toMatchObject({
        kind: "err",
        text: expect.stringContaining(`${at.files.global}: line 1`),
      });
      expect(at.argv()).toEqual(["ed", at.files.global]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports an editor that fails or is missing, with the terminal given back", () =>
    Effect.gen(function* () {
      const failing = yield* setup(null, { EDITOR: "ed" });
      failing.editor("ed", "exit 3");
      expect(yield* failing.open()).toEqual({ kind: "err", text: "ed exited with status 3." });
      const missing = yield* setup(null, { EDITOR: "absent" });
      expect(yield* missing.open()).toEqual({
        kind: "err",
        text: "absent could not be started: no such program.",
      });
      expect([failing.lent, missing.lent]).toEqual([
        ["lent", "back"],
        ["lent", "back"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("starts a known GUI editor beside the TUI, waiting for an edit only", () =>
    Effect.gen(function* () {
      for (const [editor, purpose, args] of [
        ["code --reuse-window", "edit", ["code", "--wait", "--reuse-window"]],
        ["subl -w", "edit", ["subl", "-w"]],
        ["code", "open", ["code"]],
      ] as const) {
        const at = yield* setup(null, { EDITOR: editor });
        at.editor(args[0]);
        const path = purpose === "edit" ? at.files.global : at.files.directory;
        expect(yield* at.open(path, purpose)).toMatchObject({ kind: "ok" });
        yield* at.ran;
        expect(at.argv()).toEqual([...args, path]);
        yield* waitOutsideDaemon("the editor exits", () => at.later.length > 0);
        expect(at.later).toEqual(["closed"]);
        expect(at.lent).toEqual([]);
      }
      const failing = yield* setup(null, { EDITOR: "code" });
      failing.editor("code", "exit 1");
      yield* failing.open();
      yield* waitOutsideDaemon("the editor fails", () => failing.later.length > 0);
      expect(failing.later).toEqual(["code exited with status 1."]);
    }).pipe(Effect.scoped),
  );
});

describe("config files", () => {
  it.effect("opening makes the config directory, and no file", () =>
    Effect.gen(function* () {
      const at = yield* setup(null, { EDITOR: "ed" });
      at.editor("ed");
      expect(yield* at.open()).toBeNull();
      expect(NodeFS.readdirSync(at.configDir)).toEqual([]);
      const text = "# mine\r\nwake_budget = 7";
      at.write(at.files.global, text);
      expect(yield* at.open()).toBeNull();
      expect(NodeFS.readFileSync(at.files.global, "utf8")).toBe(text);
    }).pipe(Effect.scoped),
  );

  it.effect("finds a role where it is defined: the project's table, the global file, or both", () =>
    Effect.gen(function* () {
      const at = yield* setup(null);
      const project = at.write(
        NodePath.join(at.configDir, "projects", "regent.toml"),
        `root = "/gone"\n[roles.inline]\nmodel = "x"\n[roles.both]\nmodel = "y"\n`,
      );
      const global = (role: string) =>
        at.write(NodePath.join(at.configDir, "roles", `${role}.toml`), 'model = "z"\n');
      const both = global("both");
      const only = global("only");
      const rolesOf = (role: string, where = "regent") =>
        at.files.roles(thread("a", { role, project: where }));
      expect(rolesOf("inline")).toEqual({ project, global: null });
      expect(rolesOf("both")).toEqual({ project, global: both });
      expect(rolesOf("only")).toEqual({ project: null, global: only });
      expect(rolesOf("both", "~")).toEqual({ project: null, global: both });
      expect(rolesOf("general")).toEqual({ project: null, global: null });
      expect(rolesOf("../config")).toEqual({ project: null, global: null });
      // With a project file that cannot be read, where the role is cannot be told.
      at.write(project, "[roles");
      expect(rolesOf("both")).toEqual({ project: null, global: null });
    }).pipe(Effect.scoped),
  );

  it.effect("finds a project's file, and .regent.toml in a Thread's own workspace", () =>
    Effect.gen(function* () {
      const at = yield* setup(null);
      const project = at.write(NodePath.join(at.configDir, "projects", "regent.toml"), "");
      expect(at.files.project("regent")).toBe(project);
      expect(at.files.project("gone")).toBeNull();
      expect(at.files.project("~")).toBeNull();
      const inside = (path: string, where = "regent") => {
        const a = thread("a", { project: where });
        return at.files.workspace({ ...a, workspace: { ...a.workspace, path } });
      };
      expect(inside(at.dir)).toBe(NodePath.join(at.dir, ".regent.toml"));
      expect(inside(NodePath.join(at.dir, "gone"))).toBeNull();
      expect(inside(at.dir, "~")).toBeNull();
    }).pipe(Effect.scoped),
  );
});
