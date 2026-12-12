/**
 * Request summaries (#854): who can give one, how Regent keeps it, and the `post-request-start`
 * hook that lets a script write one, driven over the daemon socket and through the CLI.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { summaryLine } from "../src/requests/requests.ts";
import { makeCli } from "./cliInProcess.ts";
import { type CreateFixture, field, piTurn, setupCreate, single } from "./createFixture.ts";

const OK: HookOutcome = { ok: true };
/** A world whose Requests run one `post-request-start` hook. */
const HOOKED = { config: '[hooks]\npost-request-start = ["sum"]' };
const TASK = "Ben has commissioned a redesign.\n\nDesign a prototype.";

const cliOf = (fixture: CreateFixture) =>
  makeCli({ root: fixture.alpha, stateDir: fixture.world.stateDir });

const userCreate = (fixture: CreateFixture, name: string, task = TASK) =>
  fixture.world.verbs.human
    .create({ where: { project: "alpha" }, name, task })
    .pipe(Effect.map((created) => ({ ...single(created), requestId: single(created).requestId! })));

const startsOf = (fixture: CreateFixture) =>
  fixture.world.hooks.runs.filter((run) => run.payload.event === "post-request-start");

describe("summaryLine", () => {
  it.each([
    ["Build the\r\nprototype\t now ", "Build the prototype now"],
    ["\u001b[31mred\u0007 ‮txt", "[31mred txt"],
    [" \n\u0000 ", ""],
    ["x".repeat(120), "x".repeat(120)],
    ["x".repeat(121), `${"x".repeat(119)}…`],
    ["🎨".repeat(200), `${"🎨".repeat(119)}…`],
  ])("keeps %j to one bounded line", (text, line) => {
    expect(summaryLine(text)).toBe(line);
  });
});

describe("a create's summary", () => {
  it.effect("an agent gives one per target, or one for the task its targets share", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const lead = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "lead",
      })).thread;
      const link = yield* fixture.world.linkOf(
        yield* fixture.world.wake(fixture.world.pi, lead.id),
      );
      const sent = yield* link.create({
        task: TASK,
        summary: "Build the\nprototype",
        targets: [
          { name: "shares" },
          { name: "renames", summary: "Draw it" },
          { name: "own-task", task: "Write the copy." },
        ],
      });
      expect(sent.isError, sent.text).toBe(false);
      const summaries = (yield* fixture.regent.requests()).map((request) => request.summary);
      expect(summaries).toEqual(["Build the prototype", "Draw it", null]);
    }).pipe(Effect.scoped),
  );

  it.effect("is refused when empty, or with no task beside it, and creates nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { run } = cliOf(fixture);
      const at = { cwd: fixture.alpha };
      const empty = yield* run(["create", "--summary", " ", "Do it."], at);
      expect(empty).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("The summary is empty."),
      });
      const idle = yield* run(["create", "--summary", "Do it"], at);
      expect(idle).toMatchObject({ code: 1, stderr: expect.stringContaining("gives no task") });
      const several = yield* run(["create", "--summary", "Do both", "One.", "Two."], at);
      expect(several).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("its own summary"),
      });
      expect(yield* fixture.regent.list()).toEqual([]);

      const given = yield* run(["create", "--summary", "Do it well", "Do it."], at);
      expect(given.code, given.stderr).toBe(0);
      expect((yield* fixture.regent.requests())[0]!.summary).toBe("Do it well");
    }).pipe(Effect.scoped),
  );
});

describe("regent summarize", () => {
  it.effect("sets a Request's summary once, for the Fleet's row to show", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const { run, json } = cliOf(fixture);
      const { requestId } = yield* userCreate(fixture, "kid");
      yield* fixture.world.drain();
      const served = () =>
        fixture.regent.show("kid").pipe(Effect.map((shown) => shown.servedRequest));
      expect(yield* served()).not.toHaveProperty("summary");

      const set = yield* run(["summarize", requestId, "Build the prototype"]);
      expect(set).toMatchObject({
        code: 0,
        stdout: `Summarized ${requestId}: Build the prototype\n`,
      });
      expect(yield* served()).toMatchObject({
        summary: "Build the prototype",
        firstLine: "Ben has commissioned a redesign.",
        excerpt: TASK,
      });
      expect(
        yield* json(["summarize", requestId, "-"], { stdin: "Draw\nthe prototype\n" }),
      ).toEqual({ requestId, summary: "Build the prototype", status: "already set" });
      expect((yield* served())?.summary).toBe("Build the prototype");

      expect(yield* run(["summarize", requestId, "\n"])).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("The summary is empty."),
      });
      expect(yield* run(["summarize", "request-none", "X"])).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("No Request request-none."),
      });

      // A hook that finishes after the Request ended has not failed.
      const late = yield* userCreate(fixture, "late");
      yield* piTurn(yield* fixture.world.processOf(fixture.world.pi, late.thread.id), "Done.");
      yield* fixture.world.drain();
      expect(yield* json(["summarize", late.requestId, "-"], { stdin: "Draw\nit\n" })).toEqual({
        requestId: late.requestId,
        summary: "Draw it",
        status: "set",
      });
      expect(yield* fixture.regent.request(late.requestId)).toMatchObject({
        state: "replied",
        summary: "Draw it",
      });
    }).pipe(Effect.scoped),
  );
});

describe("post-request-start", () => {
  it.effect("gives the whole task and its summary, and never holds back the Thread's turn", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate(HOOKED);
      const { hooks, pi, drain, verbs } = fixture.world;
      const gate = yield* Deferred.make<void>();
      hooks.play(() => Deferred.await(gate).pipe(Effect.as(OK)));
      const task = `${TASK}${" x".repeat(5_000)}`;
      const { thread, requestId } = yield* userCreate(fixture, "kid", task);
      const started = yield* hooks.next;
      expect(started.payload).toMatchObject({
        event: "post-request-start",
        thread: { id: thread.id },
        request: { id: requestId, kind: "create", state: "open", task, summary: null },
        depth: 0,
      });
      // No agent's identity, only the run's credential: what the hook starts is not the Thread.
      expect(started.env).not.toHaveProperty("REGENT_THREAD");
      expect(started.env).not.toHaveProperty("REGENT_TOKEN");

      // The hook still runs, and the turn has started and ends.
      yield* drain({ held: 1 });
      const process = pi.processes.find((each) => each.spec.threadId === thread.id)!;
      expect(process.prompts).toHaveLength(1);
      yield* piTurn(process, "Done.");
      yield* drain({ held: 1 });
      expect((yield* fixture.regent.request(requestId)).state).toBe("replied");
      yield* Deferred.succeed(gate, undefined);

      // One its creator summarized says so, and an idle create starts no Request.
      yield* verbs.human.create({
        where: { project: "alpha" },
        name: "given",
        task: TASK,
        summary: "Build it",
      });
      expect((yield* hooks.next).payload).toMatchObject({ request: { summary: "Build it" } });
      yield* verbs.human.create({ where: { project: "alpha" }, name: "idle" });
      yield* drain();
      expect(startsOf(fixture)).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("a hook sets the summary as itself; one that fails leaves the first line", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate(HOOKED);
      const { hooks, drain } = fixture.world;
      hooks.play((run) =>
        run.payload.thread?.name === "fails"
          ? Effect.succeed({ ok: false, detail: "no model" })
          : cliOf(fixture)
              .run(
                [
                  "summarize",
                  (run.payload["request"] as { id: string }).id,
                  "Build the\nprototype",
                ],
                { env: run.env },
              )
              .pipe(Effect.map((ran) => (ran.code === 0 ? OK : { ok: false, detail: ran.stderr }))),
      );
      yield* userCreate(fixture, "works");
      yield* userCreate(fixture, "fails");
      yield* drain();
      expect((yield* fixture.regent.show("works")).servedRequest?.summary).toBe(
        "Build the prototype",
      );
      expect((yield* fixture.regent.show("fails")).servedRequest).toMatchObject({
        firstLine: "Ben has commissioned a redesign.",
      });
      expect((yield* fixture.regent.show("fails")).servedRequest).not.toHaveProperty("summary");
      const failed = (yield* fixture.world.regent.attention(true)).filter(
        (item) => item.kind === "hook-failed",
      );
      expect(failed.map((item) => item.thread)).toEqual(["alpha:fails"]);
    }).pipe(Effect.scoped),
  );

  it.effect("runs for a question a Thread is asked, not for one the user is", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate(HOOKED);
      const { verbs, pi, wake, linkOf, processOf, drain } = fixture.world;
      const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const leadLink = yield* linkOf(yield* wake(pi, lead.id));
      const sent = yield* leadLink.create({ task: "Pick a color.", name: "kid" });
      expect(field(sent.text, "status")).toBe("started");
      yield* drain();
      const kid = yield* fixture.regent.show("kid");
      yield* (yield* linkOf(yield* processOf(pi, kid.id))).ask({ question: "Which one?" });
      yield* leadLink.ask({ question: "Any brand rules?" });
      yield* drain();
      expect(
        startsOf(fixture).map((run) => [
          run.payload.thread?.name,
          (run.payload["request"] as { kind: string }).kind,
        ]),
      ).toEqual([
        ["kid", "create"],
        ["lead", "question"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("regent hooks test shows the last Request the Thread was sent", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate(HOOKED);
      const { run, json } = cliOf(fixture);
      const at = { cwd: fixture.alpha };
      const { requestId } = yield* userCreate(fixture, "kid");
      yield* fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "idle" });
      const shown = yield* json(["hooks", "test", "post-request-start", "kid"], at);
      expect(shown.hooks[0].input).toMatchObject({ request: { id: requestId, task: TASK } });
      expect(yield* run(["hooks", "test", "post-request-start", "idle"], at)).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("has been sent no Request"),
      });
    }).pipe(Effect.scoped),
  );
});
