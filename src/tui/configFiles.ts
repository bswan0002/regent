/**
 * The config files the palette opens: where each one is, whether it applies to a Thread, and the
 * editor started on it. Only the user's own config names that editor: a repository's
 * `.regent.toml` and a project file refuse the key (ADR-0011).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Looks at the user's config files synchronously, as Config.ts does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { formatProblem, load, loadSettings, readToml, settingsFile } from "../config/Config.ts";
import { projectFilePath } from "../config/projectFile.ts";
import { globalRoleFile } from "../roles/Roles.ts";
import { NAME_PATTERN, NO_PROJECT } from "../threads/vocabulary.ts";
import { REPO_FILE } from "../workspaces/workspaceConfig.ts";
import { editorArgv, launchEditor, type Lend, type Purpose } from "./editor.ts";
import type { FleetThread } from "./fleetModel.ts";
import { err, ok, type Status } from "./statusLine.ts";

export interface ConfigFile {
  readonly path: string;
  readonly purpose: Purpose;
}

export interface ConfigFiles {
  /** `config.toml`, whether or not it exists. */
  readonly global: string;
  readonly directory: string;
  /** The project's file, or null without one. */
  readonly project: (name: string | null) => string | null;
  /**
   * The files that define the Thread's role: its project's, when that has a `[roles.<name>]`
   * table, and the global role file, whose keys the table overrides. Neither for the built-in
   * role, nor when the project file cannot be read, as it then cannot say which applies.
   */
  readonly roles: (thread: FleetThread) => {
    readonly project: string | null;
    readonly global: string | null;
  };
  /** `.regent.toml` in the Thread's workspace, whether or not it exists there. */
  readonly workspace: (thread: FleetThread) => string | null;
  /**
   * Opens one in the user's editor, which creates it only if they save. Resolves with what went
   * wrong, with what a GUI editor was started on, or with null once a terminal editor has closed.
   * `later` hears how that GUI editor ended.
   */
  readonly open: (
    file: ConfigFile,
    lend: Lend,
    later: (status: Status | null) => void,
  ) => Promise<Status | null>;
}

interface Options {
  readonly configDir: string;
  readonly env: NodeJS.ProcessEnv;
}

export const configFiles = ({ configDir, env }: Options): ConfigFiles => {
  const global = settingsFile(configDir);
  const existing = (file: string) => (NodeFS.existsSync(file) ? file : null);
  const project = (name: string | null) =>
    name !== null && NAME_PATTERN.test(name) ? existing(projectFilePath(configDir, name)) : null;
  const configured = () => {
    const settings = loadSettings(configDir);
    return "problem" in settings ? null : { editor: settings.tui.editor };
  };
  // What a config that has become invalid named last, so that it can still be opened.
  let known = configured();
  const problemIn = (path: string) => {
    const { settings, projectProblems } = load(configDir);
    const found = [...("problem" in settings ? [settings] : []), ...projectProblems].find(
      ({ file }) => file === path,
    );
    return found ? err(formatProblem(found)) : null;
  };
  return {
    global,
    directory: configDir,
    project,
    roles: ({ role, project: name }) => {
      if (role === null || !NAME_PATTERN.test(role)) return { project: null, global: null };
      const file = project(name);
      const parsed = file === null ? null : readToml(file);
      if (parsed?.ok === false) return { project: null, global: null };
      const { roles } = (parsed?.value ?? {}) as { readonly roles?: unknown };
      const inline = typeof roles === "object" && roles !== null && Object.hasOwn(roles, role);
      return {
        project: inline ? file : null,
        global: existing(globalRoleFile(configDir, role)),
      };
    },
    workspace: ({ project: name, workspace: { path } }) =>
      // Outside any project, Regent reads none.
      name !== NO_PROJECT && NodeFS.existsSync(path) ? NodePath.join(path, REPO_FILE) : null,
    open: async ({ path, purpose }, lend, later) => {
      try {
        known = configured() ?? known;
        const editor = editorArgv(known?.editor, env);
        if ("problem" in editor) return err(editor.problem);
        // An editor cannot save a new config.toml into a directory that is not there.
        if (path === global || path === configDir) NodeFS.mkdirSync(configDir, { recursive: true });
        const { problem, beside } = await launchEditor({
          argv: editor.argv,
          path,
          purpose,
          env,
          lend,
          ended: (failure) => later(failure === null ? problemIn(path) : err(failure)),
        });
        if (problem !== null) return err(problem);
        return beside
          ? ok(`Opened ${NodePath.basename(path)} in ${NodePath.basename(editor.argv[0]!)}.`)
          : problemIn(path);
      } catch (error) {
        return err(error instanceof Error ? error.message : String(error));
      }
    },
  };
};
