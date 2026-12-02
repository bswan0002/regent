/**
 * Where Attach runs a Harness's TUI from (#214): found on the PATH a Headless launch gets, so a
 * Layout's pane with Rex's bare PATH still finds it. Follows t3code's `resolveSpawnExecutableWithNode`
 * (`packages/shared/src/shell.ts:85-145`, commit 73c1866), without Windows' PATHEXT, and skipping
 * an empty PATH entry, which there means the cwd. `findClaude` (`../claude/launch.ts`) does the
 * same lookup for the Claude Driver.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Checks PATH synchronously, as spawn would.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { scrubbedEnv } from "../env.ts";

const isExecutableFile = (candidate: string) => {
  try {
    NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
    return NodeFS.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

/** The first executable file named `name` in `path`'s directories, if there is one. */
const findExecutable = (name: string, path: string | undefined): string | undefined => {
  for (const dir of (path ?? "").split(NodePath.delimiter)) {
    if (dir === "") continue;
    const candidate = NodePath.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
};

/**
 * Where a launch runs `command` from: itself when it names a path, else its first match on the
 * PATH of a launch with the Role's `[launch] env` (`../headless/launchEnv.ts`), else itself, for
 * the PATH it runs with to look up.
 */
export const resolveLaunchCommand = (
  command: string,
  roleEnv: Readonly<Record<string, string>>,
): string =>
  command.includes(NodePath.sep)
    ? command
    : (findExecutable(command, scrubbedEnv(process.env, roleEnv)["PATH"]) ?? command);
