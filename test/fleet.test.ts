/**
 * The `fleet` stream (#54), driven over the Daemon socket as `regent tui` reads it, and the
 * snapshot `regent list` and `regent_threads` share with it.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { FleetEvent } from "../src/fleet/fleetStream.ts";
import { fleetStream } from "../src/fleet/fleetStream.ts";
import {
  applyFleetEvent,
  emptyFleet,
  type FleetState,
  type FleetThread,
} from "../src/tui/fleetModel.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { type DelegateFixture, setupDelegate } from "./delegateFixture.ts";
import { waitFor } from "./probe.ts";

const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

const piTurn = (process: FakeProcess, text: string) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    yield* process.endTurn("completed", text);
    yield* process.handled;
  });

/** Reads the `fleet` stream in the background, applying each event as `regent tui` does. */
const watchFleet = (fixture: DelegateFixture, input: { readonly archived?: boolean } = {}) =>
  Effect.gen(function* () {
    const events: Array<FleetEvent<FleetThread>> = [];
    let state: FleetState = emptyFleet;
    yield* fixture.subscribe("fleet", input).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          const typed = event as FleetEvent<FleetThread>;
          events.push(typed);
          state = applyFleetEvent(state, typed);
        }),
      ),
      Effect.forkScoped,
    );
    yield* waitFor(() => state.loaded);
    return {
      events,
      state: () => state,
      thread: (name: string) => state.threads.find((thread) => thread.name === name),
    };
  });

describe("the fleet stream", () => {
  it.effect(
    "starts from the snapshot regent list shows, then follows a Delegate, its Reply, and an archive",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const { regent, pi } = fixture;
        const lead = yield* regent.create("lead");
        const leadProcess = yield* fixture.wake(pi, lead.id);
        const link = yield* fixture.linkOf(leadProcess);
        const fleet = yield* watchFleet(fixture);
        expect(fleet.events[0]!.type).toBe("snapshot");
        expect(fleet.state().threads).toEqual(yield* regent.list());

        const sent = yield* link.delegate({ task: "Count the files.\nThen report." });
        const requestId = field(sent.text, "request_id")!;
        yield* piTurn(leadProcess, "Delegated.");
        const child = yield* regent.show("general-1");
        const childProcess = yield* fixture.processOf(pi, child.id);
        yield* waitFor(() => childProcess.prompts.length === 1);
        // The Child sits under its Parent and serves the Request; the idle Parent waits on it.
        yield* waitFor(
          () =>
            fleet.thread("general-1")?.servedRequest?.id === requestId &&
            fleet.thread("lead")?.turnState === "waiting",
        );
        expect(fleet.thread("general-1")).toMatchObject({
          parent: lead.id,
          role: "general",
          mode: "headless",
          servedRequest: { requester: "lead", firstLine: "Count the files." },
        });
        // What the stream built matches what `regent list` reads now.
        expect(fleet.state().threads).toEqual(yield* regent.list());

        yield* piTurn(childProcess, "There are 42.");
        yield* waitFor(() => leadProcess.prompts.length === 2);
        yield* waitFor(
          () =>
            fleet.thread("general-1")?.servedRequest === null &&
            fleet.thread("lead")?.turnState !== "waiting",
        );

        yield* regent.archive(child.id);
        yield* waitFor(() => fleet.thread("general-1") === undefined);
        // Only the first event is a snapshot: the rest are updates.
        expect(fleet.events.slice(1).every((event) => event.type === "update")).toBe(true);
        expect(fleet.events.at(-1)).toMatchObject({ type: "update", removed: [child.id] });
      }).pipe(Effect.scoped),
  );

  it.effect("shows archived Threads on request, and the open Attention items", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent, pi } = fixture;
      const fleet = yield* watchFleet(fixture, { archived: true });
      // Ben's own Delegate: its Reply opens a message-to-ben Attention item.
      const started = yield* regent.delegate({ task: "Say hi." });
      const childProcess = yield* fixture.processOf(pi, started.thread.id);
      yield* waitFor(() => childProcess.prompts.length === 1);
      yield* piTurn(childProcess, "hi");
      yield* waitFor(() => fleet.state().attention.length === 1);
      expect(fleet.state().attention[0]).toMatchObject({ kind: "message-to-ben" });

      yield* regent.archive(started.thread.id);
      yield* waitFor(() => fleet.thread("general-1")?.archivedAt !== null);
      expect(fleet.thread("general-1")).toBeDefined();
    }).pipe(Effect.scoped),
  );

  it.effect("regent_threads names each Thread's Role, Parent, and the Request it serves", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { regent, pi } = fixture;
      const lead = yield* regent.create("lead");
      const leadProcess = yield* fixture.wake(pi, lead.id);
      const link = yield* fixture.linkOf(leadProcess);
      const sent = yield* link.delegate({ task: "Check the tests.\nAll of them." });
      const requestId = field(sent.text, "request_id")!;
      const child = yield* regent.show("general-1");
      const childProcess = yield* fixture.processOf(pi, child.id);
      yield* waitFor(() => childProcess.prompts.length === 1);
      const childLink = yield* fixture.linkOf(childProcess);
      const listed = yield* childLink.threads;
      const line = listed.text.split("\n").find((text) => text.startsWith("- general-1"));
      expect(line).toMatch(
        new RegExp(
          `^- general-1 \\(you\\): pi, headless, \\w+, \\d+ waiting in its Inbox; role general; Parent lead; serving Request ${requestId} from lead, open \\d+s: Check the tests\\.$`,
        ),
      );
    }).pipe(Effect.scoped),
  );
});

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
