/**
 * Pull request links (#948): a Thread linked to one pull request by URL shows that pull request's
 * badge, on that Thread alone, in place of its workspace's. Driven over the daemon socket with a
 * fake `gh` and real git checkouts.
 *
 * A reviewer hook links its Thread from the task, so the URL is read in hook policy, not by Regent;
 * two reviewers sharing a workspace keep their own badges, and the workspace owner keeps its
 * branch's. Linking reads the pull request by number: no checkout, worktree, or write to GitHub.
 * A link survives a restart, is read on the sweep's cadence, at a turn's end, and by `regent pr
 * refresh`, and keeps its last state through a failed read.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { PullRequestsLink } from "../src/pullRequests/operations.ts";
import { makeCli } from "./cliInProcess.ts";
import { type CreateFixture, gitIn, piTurn, setupCreate, single } from "./createFixture.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { connect, tempStateDir } from "./harness.ts";
import { fakeGh, iso, setupPullRequests } from "./pullRequestFixture.ts";

const OK: HookOutcome = { ok: true };

const pull = (number: number, state: "open" | "draft" | "merged" | "closed") => ({
  repo: "acme/widgets",
  number,
  state,
  url: `https://github.com/acme/widgets/pull/${number}`,
});

/**
 * A reviewer's `post-request-start` hook as a user would write it: it finds a pull request URL in
 * the task and links its Thread to it, with the run's credential, as `regent pr link` would.
 */
const linkFromTask = (fixture: CreateFixture) => (run: FakeHookRun) => {
  const task = (run.payload["request"] as { readonly task?: string } | undefined)?.task ?? "";
  const url = /https:\/\/\S+\/pull\/\d+\S*/u.exec(task)?.[0];
  if (run.payload.event !== "post-request-start" || url === undefined) return Effect.succeed(OK);
  return Effect.scoped(
    Effect.gen(function* () {
      const client = yield* connect(fixture.world.socketPath, {
        hook: { credential: run.credential },
      });
      yield* client.dispatch(PullRequestsLink, { url }, { threadId: run.payload.thread!.id });
      return OK;
    }),
  ).pipe(Effect.orDie);
};

const HOOKED = { config: '[hooks]\npost-request-start = ["link-pr"]' };

/** gh calls that could write: any with a method or a field, but GraphQL's read-only query. */
const writes = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(
    (call) =>
      call[0] === "api" &&
      !call.includes("graphql") &&
      call.some((arg) => arg === "-X" || arg === "--method" || arg === "-f" || arg === "-F"),
  );

describe("pull request links", () => {
  it.effect(
    "a reviewer hook links each Thread from its task, and badges in a shared workspace stay apart",
    () =>
      Effect.gen(function* () {
        const { gh, fixture, worker, pullRequestsOf } = yield* setupPullRequests({
          create: HOOKED,
          state: () => ({
            pulls: [{ number: 7 }, { number: 12, head: "feature" }, { number: 13, head: "other" }],
          }),
        });
        fixture.world.hooks.play(linkFromTask(fixture));
        const worktrees = gitIn(fixture.alpha, "worktree", "list");
        const branches = gitIn(fixture.alpha, "branch", "--list");
        const review = (name: string, task: string) =>
          fixture.world.dispatch(
            "thread.create",
            { project: "alpha", task, isolation: "shared", name },
            worker.id,
          );
        single(yield* review("reviewer-a", "Review https://github.com/acme/widgets/pull/12"));
        // A page under the pull request names it too.
        single(
          yield* review("reviewer-b", "Review https://github.com/acme/widgets/pull/13/files."),
        );
        yield* fixture.world.drain();

        expect(yield* pullRequestsOf("reviewer-a")).toEqual([pull(12, "open")]);
        expect(yield* pullRequestsOf("reviewer-b")).toEqual([pull(13, "open")]);
        expect((yield* fixture.regent.show("reviewer-b")).pullRequestLink).toBe(
          "https://github.com/acme/widgets/pull/13",
        );
        // The owner keeps its branch's; a Thread with no link and no workspace shows none.
        expect(yield* pullRequestsOf("worker")).toEqual([pull(7, "open")]);
        expect(yield* pullRequestsOf("helper")).toBeUndefined();
        // Read by number: no checkout, worktree, branch, or write to GitHub.
        expect(gitIn(fixture.alpha, "worktree", "list")).toBe(worktrees);
        expect(gitIn(fixture.alpha, "branch", "--list")).toBe(branches);
        expect(writes(gh.calls())).toEqual([]);
        expect(gh.calls().map((call) => call.at(-1))).toEqual(
          expect.arrayContaining(["repos/acme/widgets/pulls/12", "repos/acme/widgets/pulls/13"]),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("regent pr link replaces a workspace's badge, and unlink brings it back", () =>
    Effect.gen(function* () {
      const { fixture, pullRequestsOf } = yield* setupPullRequests({
        state: () => ({ pulls: [{ number: 7 }, { number: 12, head: "feature" }] }),
      });
      const { run } = makeCli(fixture.world);
      const at = { cwd: fixture.alpha };
      const url = "https://github.com/acme/widgets/pull/12";
      expect(yield* pullRequestsOf("worker")).toEqual([pull(7, "open")]);
      expect(yield* run(["pr", "link", "worker", url], at)).toEqual({
        code: 0,
        stdout: `Linked worker to acme/widgets #12: ${url}\n`,
        stderr: "",
      });
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toEqual([pull(12, "open")]);
      expect((yield* run(["pr", "link", "worker", url], at)).stdout).toBe(
        "worker is already linked to acme/widgets #12.\n",
      );
      expect(
        yield* run(["pr", "link", "worker", "https://github.com/acme/widgets"], at),
      ).toMatchObject({ code: 1, stderr: expect.stringContaining("is not a pull request's URL") });
      expect((yield* run(["pr", "unlink", "worker"], at)).stdout).toBe(
        "Unlinked worker's pull request.\n",
      );
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("worker")).toEqual([pull(7, "open")]);
      expect((yield* fixture.regent.show("worker")).pullRequestLink).toBeUndefined();
      expect((yield* run(["pr", "unlink", "worker"], at)).stdout).toBe(
        "worker has no linked pull request.\n",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a link is read on the sweep, at a turn's end, and by regent pr refresh", () =>
    Effect.gen(function* () {
      const { gh, fixture, helperProcess, after, pullRequestsOf } = yield* setupPullRequests();
      const { run } = makeCli(fixture.world);
      const at = { cwd: fixture.alpha };
      const url = "https://github.com/acme/widgets/pull/12";
      const now = yield* Clock.currentTimeMillis;
      const set = (fields: object) =>
        gh.set({ pulls: [{ number: 12, head: "feature", updatedAt: iso(now), ...fields }] });
      set({});
      expect((yield* run(["pr", "link", "helper", url], at)).code).toBe(0);
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("helper")).toEqual([pull(12, "open")]);
      // An active open one each minute's sweep.
      set({ isDraft: true });
      yield* after("1 minute");
      expect(yield* pullRequestsOf("helper")).toEqual([pull(12, "draft")]);
      // The linked Thread's turn end.
      set({});
      yield* piTurn(helperProcess, "Reviewed.");
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("helper")).toEqual([pull(12, "open")]);
      // regent pr refresh, which names the shared Thread's owner's workspace too.
      set({ state: "MERGED", mergedAt: iso(now) });
      expect(yield* run(["pr", "refresh", "helper"], at)).toEqual({
        code: 0,
        stdout: `Refreshing the pull requests of worker's workspace, and helper's linked ${url}.\n`,
        stderr: "",
      });
      yield* fixture.world.drain();
      expect(yield* pullRequestsOf("helper")).toEqual([pull(12, "merged")]);
    }).pipe(Effect.scoped),
  );

  it.effect("a link outlives a restart, and a failed read keeps its last state", () =>
    Effect.gen(function* () {
      const where = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const gh = yield* fakeGh;
      gh.set({ pulls: [{ number: 12, head: "feature" }] });
      yield* Effect.gen(function* () {
        const { fixture, pullRequestsOf } = yield* setupPullRequests({ gh, create: where });
        yield* fixture.world.dispatch(
          PullRequestsLink,
          { url: "https://github.com/acme/widgets/pull/12" },
          (yield* fixture.regent.show("helper")).id,
        );
        yield* fixture.world.drain();
        expect(yield* pullRequestsOf("helper")).toEqual([pull(12, "open")]);
      }).pipe(Effect.scoped);
      gh.set({ pulls: [], offline: "error connecting to api.github.com" });
      const fixture = yield* setupCreate({ ...where, git: true, github: gh.runner });
      yield* fixture.world.drain();
      const { run } = makeCli(fixture.world);
      expect((yield* run(["pr", "refresh", "helper"], { cwd: fixture.alpha })).code).toBe(0);
      yield* fixture.world.drain();
      expect((yield* fixture.regent.show("helper")).pullRequests).toEqual([pull(12, "open")]);
    }).pipe(Effect.scoped),
  );
});
