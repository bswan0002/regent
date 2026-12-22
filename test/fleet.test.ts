/**
 * The `fleet` stream (#54), driven over the daemon socket as `regent tui` reads it, and the
 * snapshot `regent list` and `regent_threads` share with it.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { fleetStream } from "../src/fleet/fleetStream.ts";
import type { FleetThread } from "../src/tui/fleetModel.ts";
import { setupAttach } from "./attachFixture.ts";
import { watchFleet } from "./fleetProbe.ts";
import { piTurn, setupCreate, single } from "./createFixture.ts";
import { tempStateDir } from "./harness.ts";

const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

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
        yield* fleet.matches;

        const task = `Count the files.\nThen report.${" x".repeat(5_000)}`;
        const sent = yield* link.create({ task });
        const requestId = field(sent.text, "request_id")!;
        yield* piTurn(leadProcess, "Created.");
        const child = yield* regent.show("general-1");
        const childProcess = yield* fixture.world.processOf(pi, child.id);
        expect(childProcess.prompts).toHaveLength(1);
        // What the stream built matches what `regent list` reads.
        yield* fleet.matches;
        // The child sits under its parent and serves the Request; the idle parent waits on it.
        expect(fleet.thread("general-1")).toMatchObject({
          parent: lead.id,
          role: "general",
          mode: "headless",
          servedRequest: {
            id: requestId,
            requester: "lead",
            firstLine: "Count the files.",
            excerpt: `${task.slice(0, 3_999)}…`,
          },
        });
        expect(fleet.thread("lead")?.turnState).toBe("waiting");

        // Only the requester is renamed. The responder displays its name too.
        yield* fixture.world.dispatch("thread.rename", { name: "owner" }, lead.id);
        yield* fleet.matches;
        expect(fleet.thread("general-1")?.servedRequest?.requester).toBe("owner");
        yield* fixture.world.dispatch("thread.rename", { name: "lead" }, lead.id);
        yield* fleet.matches;
        yield* piTurn(childProcess, "There are 42.");
        yield* fleet.matches;
        expect(leadProcess.prompts).toHaveLength(2);
        expect(fleet.thread("general-1")?.servedRequest).toBeNull();
        expect(fleet.thread("lead")?.turnState).not.toBe("waiting");

        yield* archive(child.id);
        yield* fleet.matches;
        expect(fleet.thread("general-1")).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.effect("picks up same-size config edits and wait changes for both subscribers", () =>
    Effect.gen(function* () {
      const fixture = yield* setupCreate({ config: "wake_budget = 3" });
      const { world } = fixture;
      const clients = [yield* watchFleet(fixture), yield* watchFleet(fixture)];
      const check = Effect.forEach(clients, (client) => client.matches);
      const thread = (yield* world.verbs.human.create({ where: { project: "alpha" }, name: "one" }))
        .thread;
      yield* check;
      world.writeConfig("wake_budget = 5");
      yield* world.dispatch("thread.rename", { name: "two" }, thread.id);
      yield* check;
      expect(clients[0]!.thread("two")?.wakeBudget).toBe(5);
      const process = yield* world.wake(world.pi, thread.id);
      yield* process.startTurn;
      yield* process.handled;
      yield* check;
      const link = yield* world.linkOf(process);
      const wait = yield* link.wait({ command: ["echo", "done"] });
      yield* check;
      yield* world.waits.end(field(wait.text, "wait_id")!, { code: 0 });
      yield* check;
    }).pipe(Effect.scoped),
  );

  it.effect("follows an attach and the wrapper exit back to headless", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* fixture.idleThread;
      const fleet = yield* watchFleet(fixture);
      const { wrapper } = yield* fixture.attachRunning(thread.id);
      yield* fleet.matches;
      expect(fleet.thread(thread.name)?.mode).toBe("attached");
      yield* wrapper.exited(0);
      yield* fleet.matches;
      expect(fleet.thread(thread.name)?.mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect("shows every client one order as Threads are placed and moved, kept by a restart", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const names = (threads: ReadonlyArray<FleetThread>) => threads.map((thread) => thread.name);
      const saved = yield* Effect.gen(function* () {
        const fixture = yield* setupCreate(dirs);
        const { human } = fixture.world.verbs;
        for (const name of ["a", "b", "c"]) {
          yield* human.create({ where: { project: "alpha" }, name });
        }
        const clients = [yield* watchFleet(fixture), yield* watchFleet(fixture)];
        expect(names(clients[1]!.state().threads)).toEqual(["a", "b", "c"]);
        yield* human.set({
          thread: { ref: "c" },
          place: { side: "before", sibling: { ref: "a" } },
        });
        // Two clients that asked from the same tree: both orders hold, the later one last.
        yield* Effect.all(
          [
            human.set({ thread: { ref: "b" }, place: { side: "before", sibling: { ref: "c" } } }),
            human.set({ thread: { ref: "a" }, parent: { ref: "c" } }),
          ],
          { concurrency: "unbounded" },
        );
        for (const client of clients) {
          yield* client.matches;
          expect(names(client.state().threads)).toEqual(["b", "c", "a"]);
        }
        return clients[0]!.state().threads;
      }).pipe(Effect.scoped);
      const again = yield* setupCreate(dirs);
      const fleet = yield* watchFleet(again);
      expect(fleet.state().threads).toEqual(saved);
      yield* again.world.verbs.human.create({ where: { project: "alpha" }, name: "d" });
      yield* fleet.matches;
      expect(names(fleet.state().threads)).toEqual(["b", "c", "a", "d"]);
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
      yield* fleet.matches;
      expect(fleet.thread("general-1")?.archivedAt).not.toBeNull();
      expect(fleet.thread("general-1")).toBeDefined();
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
