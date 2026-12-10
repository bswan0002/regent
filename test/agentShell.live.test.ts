/**
 * `regent` from a real pi or Codex agent's shell (#234): the real CLI, daemon, harness, and the
 * guide's `regent-create-in` script. Each agent runs the script and a `regent send` with its
 * bash tool. Both act as its Thread, proven by the session its harness names in the shell
 * (`src/cli/shellIdentity.ts`): `PI_SESSION_FILE` for pi, `CODEX_THREAD_ID` for Codex.
 * Opt-in: `vp run test:live` (see `liveFixture.ts`).
 *
 * The Codex Thread runs in `bypassPermissions`: a `workspace-write` sandbox keeps its shell off
 * the daemon's socket, and regent leaves it closed. The pi Thread runs commands with pi's own
 * bash tool: a package's shell tool that names no session (as a Codex-style exec tool may)
 * makes `regent` refuse, so the project's pi settings turn off the resources of the user's packages
 * (`turnOffPiPackages`). A nested harness is refused before it gets
 * this far, by the same proof; `workflowGuide.test.ts` covers that with each harness's variables.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the shim the agents' shells run regent through.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { BIN } from "./cliProcess.ts";
import {
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piDefaultModel,
  POLL,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

const EXAMPLES = NodePath.resolve(import.meta.dirname, "../docs/user/examples");

/**
 * Turns off, for pi in `root`, every resource of the packages the user's pi settings load, so the
 * agent's shell commands run in pi's own bash tool, which names its session. A project entry for
 * a package overrides the global one; `autoload: false` keeps an npm or git package from being
 * installed into the project. The user's settings are only read.
 */
const turnOffPiPackages = (root: string) => {
  const global = NodePath.join(NodeOS.homedir(), ".pi", "agent", "settings.json");
  const packages: ReadonlyArray<string | { readonly source: string }> = NodeFS.existsSync(global)
    ? (JSON.parse(NodeFS.readFileSync(global, "utf8")).packages ?? [])
    : [];
  const off = { extensions: [], skills: [], prompts: [], themes: [] };
  NodeFS.mkdirSync(NodePath.join(root, ".pi"));
  NodeFS.writeFileSync(
    NodePath.join(root, ".pi", "settings.json"),
    JSON.stringify({
      packages: packages.map((entry) => {
        const source = typeof entry === "string" ? entry : entry.source;
        return NodePath.isAbsolute(source)
          ? { source, ...off }
          : { source, autoload: false, ...off };
      }),
    }),
  );
};
const CODEX_MODEL = "gpt-6-luna";

describe.skipIf(!LIVE)("regent from a pi or Codex agent's shell, live", () => {
  let live: LiveFixture;
  /** This checkout's `regent`, and the guide's `regent-create-in` beside it. */
  let bin: string;

  beforeAll(() => {
    live = makeLiveFixture("shell");
    bin = NodeFS.mkdtempSync(NodePath.join(live.configDir, "bin-"));
    NodeFS.writeFileSync(
      NodePath.join(bin, "regent"),
      `#!/bin/sh\nexec '${process.execPath}' '${BIN}' "$@"\n`,
      { mode: 0o755 },
    );
    NodeFS.copyFileSync(
      NodePath.join(EXAMPLES, "bin", "regent-create-in"),
      NodePath.join(bin, "regent-create-in"),
    );
    NodeFS.chmodSync(NodePath.join(bin, "regent-create-in"), 0o755);
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it.each([
    { harness: "pi" as const, model: () => piDefaultModel(), mode: undefined, effort: undefined },
    {
      harness: "codex" as const,
      model: () => CODEX_MODEL,
      mode: "bypassPermissions",
      effort: "low",
    },
  ])(
    "a $harness agent's regent send and regent create-in act as its Thread",
    async ({ harness, model, mode, effort }) => {
      const work = `work-${harness}`;
      const target = `to-${harness}`;
      const mainRef = `${target}:${target}-main`;
      const root = live.project(work, {
        harness,
        model: model(),
        ...(effort === undefined ? {} : { effort }),
      });
      if (harness === "pi") turnOffPiPackages(root);
      if (mode !== undefined) live.appendProject(work, `permission_mode = "${mode}"\n`);
      live.project(target, { harness: "pi", model: piDefaultModel() });

      // The PATH is spelled out: a shell's own profile may reorder it.
      const regent = `PATH='${bin}':"$PATH" regent`;
      const created = await live.regent(
        "create",
        "--project",
        work,
        "--name",
        "impl",
        [
          "Run these two shell commands with your bash tool, exactly as written, one after the other:",
          `${regent} create-in ${target} "Reply with just: hi"`,
          `${regent} send ${mainRef} "hello from ${harness}'s shell"`,
          "Then reply with just: done",
        ].join("\n"),
      );
      const impl = `${work}:impl`;
      const ended = await live.turnEnded(impl, undefined);
      const shown = await live.show(impl);
      // What its shell commands printed, from the pi session file; Codex's are in its rollout.
      const outputs =
        harness === "pi"
          ? NodeFS.readFileSync(shown.session.current, "utf8")
              .split("\n")
              .filter((line) => line.includes('"toolResult"'))
          : [];
      const why = JSON.stringify({ thread: shown, outputs });
      expect(ended, why).toMatchObject({ status: "completed" });

      // create-in created the orchestrator as the agent, with its project's defaults, and the
      // child under it.
      const main = await live.show(mainRef);
      expect(main, why).toMatchObject({ creator: created.thread.id, harness: "pi" });
      const listed = await live.regent("list", "--project", target);
      expect(listed.threads, why).toContainEqual(
        expect.objectContaining({ parent: main.id, creator: created.thread.id }),
      );

      // The Message came from the Thread, not from the human.
      await expect
        .poll(async () => (await live.show(mainRef)).recentMessages, POLL)
        .toContainEqual(
          expect.objectContaining({
            sender: impl,
            senderThreadId: created.thread.id,
            body: expect.stringContaining(`hello from ${harness}`),
          }),
        );
    },
    SCENARIO_TIMEOUT,
  );
});
