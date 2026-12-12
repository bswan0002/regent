/**
 * The `fleet` stream (#54), driven over the daemon socket as `regent tui` reads it, and the
 * snapshot `regent list` and `regent_threads` share with it.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { FleetEvent } from "../src/fleet/fleetStream.ts";
import { fleetStream } from "../src/fleet/fleetStream.ts";
import { isSettled } from "../src/fleet/scope.ts";
import {
  applyFleetEvent,
  emptyFleet,
  type FleetState,
  type FleetThread,
} from "../src/tui/fleetModel.ts";
import { type CreateFixture, piTurn, setupCreate, single } from "./createFixture.ts";

const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

/**
 * Reads the `fleet` stream in the background onto a queue, and applies each event as `regent tui`
 * does when the test takes it.
 */
const watchFleet = (fixture: CreateFixture, input: { readonly archived?: boolean } = {}) =>
  Effect.gen(function* () {
    let state: FleetState = emptyFleet;
    const events = yield* Queue.unbounded<FleetEvent<FleetThread>>();
    yield* fixture.world.subscribe("fleet", input).pipe(
      Stream.runForEach((event) => Queue.offer(events, event as FleetEvent<FleetThread>)),
      Effect.forkScoped,
    );
    /** Applies the stream's events, waiting on each, until `check` holds. */
    const until = (check: (state: FleetState) => boolean) =>
      Effect.gen(function* () {
        while (!check(state)) state = applyFleetEvent(state, yield* Queue.take(events));
      });
    yield* until((loaded) => loaded.loaded);
    return {
      state: () => state,
      thread: (name: string) => state.threads.find((thread) => thread.name === name),
      until,
    };
  });

/**
 * Drains the daemon, then applies the stream's events until they match what `regent list` reads:
 * the daemon can commit a change the stream has not delivered yet.
 */
const listMatches = (
  fixture: CreateFixture,
  fleet: Effect.Success<ReturnType<typeof watchFleet>>,
) =>
  Effect.gen(function* () {
    yield* fixture.world.drain();
    const listed = yield* fixture.regent.list();
    yield* fleet.until(() => Equal.equals(fleet.state().threads, listed));
  });

describe("the fleet stream", () => {
  it.effect(
    "starts from the snapshot regent list shows, then follows a create, its Reply, and an archive",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupCreate();
        const {
          regent,
          world: {
            verbs,
            pi,
            regent: { archive },
          },
        } = fixture;
        const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
          .thread;
        const leadProcess = yield* fixture.world.wake(pi, lead.id);
        const link = yield* fixture.world.linkOf(leadProcess);
        const fleet = yield* watchFleet(fixture);
        yield* listMatches(fixture, fleet);

        const sent = yield* link.create({
          task: `Count the files.\nThen report.${" x".repeat(5_000)}`,
        });
        const requestId = field(sent.text, "request_id")!;
        yield* piTurn(leadProcess, "Created.");
        const child = yield* regent.show("general-1");
        const childProcess = yield* fixture.world.processOf(pi, child.id);
        expect(childProcess.prompts).toHaveLength(1);
        // What the stream built matches what `regent list` reads.
        yield* listMatches(fixture, fleet);
        // The child sits under its parent and serves the Request; the idle parent waits on it.
        expect(fleet.thread("general-1")).toMatchObject({
          parent: lead.id,
          role: "general",
          mode: "headless",
          servedRequest: {
            id: requestId,
            requester: "lead",
            firstLine: "Count the files.",
            // Past the first line, cut to 4,000 characters (#853).
            excerpt: `Count the files.\nThen report.${" x".repeat(5_000)}`.slice(0, 3_999) + "…",
          },
        });
        expect(fleet.thread("lead")?.turnState).toBe("waiting");

        yield* piTurn(childProcess, "There are 42.");
        yield* listMatches(fixture, fleet);
        expect(leadProcess.prompts).toHaveLength(2);
        expect(fleet.thread("general-1")?.servedRequest).toBeNull();
        expect(fleet.thread("lead")?.turnState).not.toBe("waiting");

        yield* archive(child.id);
        yield* listMatches(fixture, fleet);
        expect(fleet.thread("general-1")).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.effect("shows archived Threads on request, and the open attention items", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const {
        world: {
          verbs,
          pi,
          regent: { archive },
        },
      } = fixture;
      const fleet = yield* watchFleet(fixture, { archived: true });
      // The user's own create: its Reply opens a message-to-human attention item.
      const started = single(
        yield* verbs.human.create({ where: { project: "alpha" }, task: "Say hi." }),
      );
      const childProcess = yield* fixture.world.processOf(pi, started.thread.id);
      expect(childProcess.prompts).toHaveLength(1);
      yield* piTurn(childProcess, "hi");
      yield* fixture.world.drain();
      yield* fleet.until((state) => state.attention.length > 0);
      expect(fleet.state().attention).toHaveLength(1);
      expect(fleet.state().attention[0]).toMatchObject({ kind: "message-to-human" });

      yield* archive(started.thread.id);
      yield* listMatches(fixture, fleet);
      expect(fleet.thread("general-1")?.archivedAt).not.toBeNull();
      expect(fleet.thread("general-1")).toBeDefined();
    }).pipe(Effect.scoped),
  );

  // #689: a settled Thread is live, so the fleet holds it whatever an older client asks.
  it.effect("holds a settled Thread, with no settled input and with settled: false", () =>
    Effect.gen(function* () {
      const {
        world: { verbs, subscribe, query, drain },
      } = yield* setupCreate();
      const kid = (yield* verbs.human.create({ where: { project: "alpha" }, name: "kid" })).thread;
      expect((yield* verbs.human.settle({ thread: { ref: kid.id } })).settled.outcome).toBe(
        "settled",
      );
      yield* drain();

      for (const input of [{}, { settled: false }]) {
        const snapshot = yield* subscribe("fleet", input).pipe(Stream.runHead);
        expect(
          snapshot._tag === "Some" && snapshot.value.type === "snapshot"
            ? snapshot.value.threads.map((thread) => [thread.name, isSettled(thread)])
            : snapshot,
        ).toEqual([["kid", true]]);
        const listed = yield* query("thread.list", { ...input, all: true });
        expect(listed.threads.map((thread) => [thread.name, isSettled(thread)])).toEqual([
          ["kid", true],
        ]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("regent_threads names each Thread's role, parent, and the Request it serves", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate();
      const {
        regent,
        world: { verbs, pi },
      } = fixture;
      const lead = (yield* verbs.human.create({ where: { project: "alpha" }, name: "lead" }))
        .thread;
      const leadProcess = yield* fixture.world.wake(pi, lead.id);
      const link = yield* fixture.world.linkOf(leadProcess);
      const sent = yield* link.create({ task: "Check the tests.\nAll of them." });
      const requestId = field(sent.text, "request_id")!;
      const child = yield* regent.show("general-1");
      const childProcess = yield* fixture.world.processOf(pi, child.id);
      expect(childProcess.prompts).toHaveLength(1);
      const childLink = yield* fixture.world.linkOf(childProcess);
      const listed = yield* childLink.threads;
      const line = listed.text.split("\n").find((text) => text.startsWith("- general-1"));
      expect(line).toMatch(
        new RegExp(
          `^- general-1 \\(you\\): pi, headless, \\w+, \\d+ waiting in its inbox; role general; parent lead; serving Request ${requestId} from lead, open \\d+s: Check the tests\\.$`,
        ),
      );
    }).pipe(Effect.scoped),
  );
});

/**
 * The stream's bound, below the socket: a socket reader cannot be made to fall behind on cue, so
 * these drive `fleetStream` directly, as `boundedFeed.test.ts` drives the bounded feed.
 */
describe("fleetStream", () => {
  it.effect(
    "a reader that falls behind gets a marker, then a fresh snapshot, never stale updates",
    () =>
      Effect.gen(function* () {
        let version = 0;
        const read = Effect.sync(() => {
          version++;
          return { threads: [{ id: "a", version }], attention: [] };
        });
        // Five changes arrive before the reader starts; two marks fit.
        const stream = yield* fleetStream(Stream.range(1, 5), read, 2);
        yield* Effect.yieldNow;
        const events = yield* Stream.runCollect(stream);
        expect(events).toEqual([
          { type: "snapshot", threads: [{ id: "a", version: 1 }], attention: [] },
          { type: "update", threads: [{ id: "a", version: 2 }], removed: [] },
          { type: "update", threads: [{ id: "a", version: 3 }], removed: [] },
          { type: "dropped", count: 3 },
          { type: "snapshot", threads: [{ id: "a", version: 4 }], attention: [] },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("sends nothing for a change that leaves the fleet as the reader holds it", () =>
    Effect.gen(function* () {
      const read = Effect.succeed({ threads: [{ id: "a" }], attention: [] });
      const stream = yield* fleetStream(Stream.range(1, 3), read, 10);
      const events = yield* Stream.runCollect(stream);
      expect(events).toEqual([{ type: "snapshot", threads: [{ id: "a" }], attention: [] }]);
    }).pipe(Effect.scoped),
  );
});
