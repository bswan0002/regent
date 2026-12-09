/**
 * The live check of OpenCode's delivery evidence (ADR-0017, ADR-0022): the facts the OpenCode
 * settle step (`src/opencode/evidence.ts`) relies on, on the real `opencode serve`. Opt-in:
 * `vp run test:live` (see `liveFixture.ts`).
 *
 * The real driver starts a long turn, and a second prompt waits behind it in the session's inbox.
 * Then the server is SIGKILLed by its captured pid, as a daemon that dies takes it down. On a
 * fresh server, regent's reader finds the first prompt read and the second unread, and takes the
 * second out of the inbox, so no later execution runs it as well.
 *
 * It drives OpenCode itself, with no daemon, as `codexDeliveryEvidence.live.test.ts` drives Codex:
 * the facts are OpenCode's. It runs on the user's own OpenCode config and sign-in, in a temp folder
 * outside git, on `$REGENT_LIVE_OPENCODE_MODEL` or the config's default model, and deletes its
 * session afterwards. It is skipped when no model can run.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives a real OpenCode server in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { scrubbedEnv } from "../src/env.ts";
import { openCodeEvidence } from "../src/opencode/evidence.ts";
import { makeOpenCodeDriver } from "../src/opencode/OpenCodeDriver.ts";
import { startOpenCodeServer } from "../src/opencode/server.ts";
import { delivering, watchEvents } from "./driverContract.ts";
import { LIVE, SCENARIO_TIMEOUT } from "./liveFixture.ts";

const MODEL = process.env["REGENT_LIVE_OPENCODE_MODEL"];
/** The failure classes that mean no model can run here, rather than a fault in regent. */
const NO_MODEL = ["credentials", "usage-limit", "billing"];

describe.skipIf(!LIVE)("OpenCode's delivery evidence, live", () => {
  /** The scenario; it answers why no model can run, or undefined once it has run. */
  const scenario = Effect.gen(function* () {
    const cwd = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgo-")));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(cwd, { recursive: true, force: true })),
    );
    const env = scrubbedEnv(process.env) as Record<string, string>;
    const spec = {
      threadId: "thread-live",
      cwd,
      model: MODEL,
      permissionMode: "bypassPermissions" as const,
      sessionRef: undefined,
      mustResume: false,
      launchArgs: [],
      env,
    };

    // Probe: the first turn shows whether a model can run at all.
    const first = yield* makeOpenCodeDriver().start(spec);
    const sessionRef = first.sessionRef;
    // Delete the session afterwards, on a server of its own.
    yield* Effect.addFinalizer(() =>
      Effect.scoped(
        startOpenCodeServer({ command: "opencode", args: [], cwd, env, config: "{}" }).pipe(
          Effect.flatMap((server) => server.request("DELETE", `/api/session/${sessionRef}`)),
        ),
      ).pipe(Effect.ignore),
    );
    const events = yield* watchEvents(first);
    yield* first.prompt(delivering("Reply with just: ready"));
    const probe = yield* events.next("turn-ended");
    const failure = probe.failure;
    if (probe.outcome === "failed" && failure && NO_MODEL.includes(failure.class)) {
      yield* first.stop;
      return `${failure.class}: ${failure.label}`;
    }
    expect(probe.outcome).toBe("completed");

    const read = delivering(
      "Run the shell command `sleep 120` with your bash tool, then reply with just: slept",
    );
    const unread = delivering("Reply with just: AFTER");
    const started = yield* first.prompt(read);
    yield* events.next("turn-started");
    // The model reads the prompt as its execution starts, and runs the sleep.
    while ((yield* events.next("activity")).activity.kind !== "tool-started") {
      // Its text before the tool call.
    }
    const queued = yield* first.prompt(unread);
    expect(queued.disposition).toBe("queued");

    // The server dies as a daemon that dies takes it down: its process group, by the pid this
    // test's driver spawned.
    process.kill(-first.pid, "SIGKILL");
    yield* first.exited;

    const evidence = openCodeEvidence({ command: "opencode" });
    const evidenceSpec = {
      cwd,
      sessionRef,
      env,
      launchArgs: [],
      mode: "headless" as const,
      deliveries: [read, unread].map((input) => ({
        deliveryId: input.deliveryId,
        text: input.text,
        sentAt: 0,
      })),
    };
    expect(yield* evidence(evidenceSpec)).toEqual({
      [read.deliveryId]: "read",
      [unread.deliveryId]: "unread",
    });
    expect(started.ref).toBeDefined();

    // Taken back: a fresh server's inbox holds nothing of regent's, so nothing runs it twice.
    const check = yield* startOpenCodeServer({
      command: "opencode",
      args: [],
      cwd,
      env,
      config: "{}",
    });
    const inbox = yield* check.request("GET", `/api/session/${sessionRef}/inbox`);
    expect(inbox).toMatchObject({ data: [] });
    // A second read finds the same.
    expect(yield* evidence(evidenceSpec)).toEqual({
      [read.deliveryId]: "read",
      [unread.deliveryId]: "unread",
    });
    return undefined;
  }).pipe(Effect.scoped);

  it.live(
    "finds a prompt the model read, and takes back one left in the inbox by a killed server",
    (ctx) =>
      scenario.pipe(
        Effect.map((unavailable) =>
          ctx.skip(unavailable !== undefined, `No OpenCode model can run here (${unavailable})`),
        ),
      ),
    SCENARIO_TIMEOUT,
  );
});
