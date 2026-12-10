/**
 * A command workspace provider whose create and restore scripts the test holds, and may fail
 * (#620, #651). Neither holds nor fails until `hold` or `holdAndFail`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the provider's scripts and their markers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";

export const heldWorkspace = Effect.gen(function* () {
  const bin = yield* tempStateDir;
  const made = NodePath.join(bin, "made");
  const release = NodePath.join(bin, "release");
  const fail = NodePath.join(bin, "fail");
  NodeFS.writeFileSync(release, "");
  const script = (name: string, lines: ReadonlyArray<string>) => {
    const path = NodePath.join(bin, name);
    NodeFS.writeFileSync(path, `#!/bin/sh\n${lines.join("\n")}\n`, { mode: 0o755 });
    return path;
  };
  const hold = [
    `touch ${made}`,
    `while [ ! -e ${release} ]; do sleep 0.05; done`,
    `if [ -e ${fail} ]; then echo 'disk quota exceeded' >&2; exit 3; fi`,
  ];
  const create = script("create.sh", [
    ...hold,
    'git -C "$REGENT_PROJECT_ROOT" worktree add -q -b "$REGENT_WORKSPACE_BRANCH" "$REGENT_WORKSPACE_SUGGESTED_PATH" "$REGENT_WORKSPACE_BASE" >&2',
    'echo "$REGENT_WORKSPACE_SUGGESTED_PATH"',
  ]);
  const restore = script("restore.sh", hold);
  const remove = script("remove.sh", ['git worktree remove "$REGENT_WORKSPACE_PATH"']);
  return {
    /** The project file's lines that choose this provider. */
    projectToml: `workspace_provider = "command"\n[workspace]\ncreate = "sh ${create}"\nremove = "sh ${remove}"\nrestore = "sh ${restore}"\n`,
    /** The next create or restore waits for `release`, then succeeds. */
    hold: () => {
      NodeFS.rmSync(made, { force: true });
      NodeFS.rmSync(release);
    },
    /** The next create or restore waits for `release`, then fails. */
    holdAndFail: () => {
      NodeFS.rmSync(made, { force: true });
      NodeFS.rmSync(release);
      NodeFS.writeFileSync(fail, "");
    },
    /** The create or restore script is running, and holds its effect, so a drain would hang. */
    started: waitOutsideDaemon("the workspace script has started", () => NodeFS.existsSync(made)),
    release: () => NodeFS.writeFileSync(release, ""),
  };
});
