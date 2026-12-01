/**
 * The real Rex hidden-TUI port's env (#66): the TUI gets the launch env plus its own block's
 * `REX_*`, never a pane identity from the launch. Needs a running Rex server:
 * `REGENT_LIVE=1 pnpm vp test run test/hiddenTui.live.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The TUI records its env to a plain file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeRexHiddenTui } from "../src/birth/HiddenTui.ts";
import { tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

const LIVE = process.env["REGENT_LIVE"] === "1";
const PATH = process.env["PATH"] ?? "/usr/bin:/bin";
const OWN_BLOCK = process.env["REX_BLOCK"];

describe.skipIf(!LIVE)("the Rex hidden TUI", () => {
  it.effect("runs the TUI with the launch env and its own block's REX_*", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const envFile = NodePath.join(dir, "tui-env.json");
      const session = yield* makeRexHiddenTui().launch({
        label: "regent-hidden-env-probe",
        cwd: dir,
        argv: [
          process.execPath,
          "-e",
          // Written whole, then renamed, so the file never shows half-written to the test.
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(`${envFile}.tmp`)}, JSON.stringify(process.env)); fs.renameSync(${JSON.stringify(`${envFile}.tmp`)}, ${JSON.stringify(envFile)}); setInterval(() => {}, 1000);`,
        ],
        env: { PATH, LAUNCH_VAR: "yes" },
        transcriptPath: NodePath.join(dir, "transcript.jsonl"),
      });
      yield* session.begin;
      yield* waitFor(() => NodeFS.existsSync(envFile));
      const env = JSON.parse(NodeFS.readFileSync(envFile, "utf8")) as Record<string, string>;
      expect(env["LAUNCH_VAR"]).toBe("yes");
      expect(env["REX_BLOCK"]).toMatch(/^block:/);
      expect(env["REX_BLOCK"]).not.toBe(OWN_BLOCK);
      expect(env["REX_SERVER"]).toMatch(/^unix:/);
      // `env -i` still keeps out everything else the Rex server has.
      expect(env["TERM_PROGRAM"]).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});
