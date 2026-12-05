/**
 * Lost sessions (ticket #14), driven over the daemon socket as the CLI drives it. A fake driver
 * plays a harness whose session can no longer be resumed: at start (its transcript or file is
 * gone), or after it started (Claude's "No conversation found", or its `resume_return` dialog).
 * Following a session across `/clear` is in `claudeHeadless.test.ts`, and across a pi session
 * switch in `headless.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { setupMessaging } from "./messagingFixture.ts";

/** A Thread that ran one turn and whose process then exited, as after idle teardown. */
const withPastTurn = Effect.gen(function* () {
  const fixture = yield* setupMessaging;
  const { fake, regent, verbs, wake, drain } = fixture;
  const thread = (yield* verbs.human.create({ where: { project: "alpha" }, name: "worker" }))
    .thread;
  const first = yield* wake(thread.id);
  yield* first.startTurn;
  yield* first.endTurn("completed", "Started the migration.");
  yield* first.handled;
  yield* first.exit(0);
  yield* first.released;
  yield* drain();
  expect((yield* regent.show(thread.id)).lease).toBeNull();
  expect(fake.processes).toHaveLength(1);
  return { ...fixture, thread, first };
});

describe("a lost session", () => {
  it.effect(
    "is replaced by a new session seeded with the Thread's record, and the user hears",
    () =>
      Effect.gen(function* () {
        const { fake, regent, verbs, drain, thread, first } = yield* withPastTurn;
        fake.loseSession(first.sessionRef);

        const sent = (yield* verbs.human.send({ to: { ref: thread.id }, body: "Carry on." })).sent;
        expect(sent).toMatchObject({ outcome: "woke" });

        // The resume fails, so a new session starts, and its first prompt carries the seed.
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toHaveLength(1);
        const second = fake.latest;
        expect(second.spec.sessionRef).toBeUndefined();
        const [prompt] = second.prompts;
        expect(prompt).toContain(
          `Your previous session (${first.sessionRef}) could not be resumed`,
        );
        expect(prompt).toContain("its transcript is missing");
        expect(prompt).toContain("Message from the human:\nStart.");
        expect(prompt).toContain("Your final reply in that turn:\nStarted the migration.");
        // The seed's record comes before the Message it carries.
        expect(prompt!.indexOf("</regent-record>")).toBeLessThan(prompt!.indexOf("Carry on."));

        const detail = yield* regent.show(thread.id);
        expect(detail.session.current).toBe(second.sessionRef);
        expect(detail.session.superseded).toEqual([first.sessionRef]);
        expect(yield* regent.attention()).toEqual([
          expect.objectContaining({ kind: "lost-session", thread: "alpha/worker" }),
        ]);

        // The seed opens the new session's first prompt only.
        yield* second.startTurn;
        yield* second.endTurn("completed", "Resumed.");
        yield* second.handled;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "And then?" });
        yield* drain();
        expect(second.prompts).toHaveLength(2);
        expect(second.prompts[1]).not.toContain("could not be resumed");

        // The user messaging the Thread shows they have seen it.
        expect(yield* regent.attention()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("holds the Thread when its session file changed recently, until the user says go", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, thread, first } = yield* withPastTurn;
      fake.loseSession(first.sessionRef, yield* Clock.currentTimeMillis);

      yield* verbs.human.send({ to: { ref: thread.id }, body: "Carry on." });
      yield* drain();
      const held = yield* regent.attention();
      expect(held).toEqual([
        expect.objectContaining({ kind: "session-held", thread: "alpha/worker" }),
      ]);
      expect(held[0]!.summary).toContain("its session file changed");
      // No new session: one could fork the old one.
      expect(fake.processes).toHaveLength(1);
      const detail = yield* regent.show(thread.id);
      expect(detail.session).toEqual({ current: first.sessionRef, superseded: [], held: true });
      expect(detail.inboxCount).toBe(1);
      expect(detail.recentMessages[0]).toMatchObject({
        body: "Carry on.",
        outcome: "held",
        status: "pending",
      });

      // The user's next Message tells regent to replace the session, with both Messages.
      const sent = (yield* verbs.human.send({
        to: { ref: thread.id },
        body: "Nothing else uses it; go ahead.",
      })).sent;
      expect(sent).toMatchObject({ outcome: "woke" });
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      const [prompt] = fake.latest.prompts;
      expect(prompt).toContain("could not be resumed");
      expect(prompt).toContain("Carry on.");
      expect(prompt).toContain("Nothing else uses it; go ahead.");
      const after = yield* regent.show(thread.id);
      expect(after.session.current).toBe(fake.latest.sessionRef);
      expect(after.session.superseded).toEqual([first.sessionRef]);
      const items = yield* regent.attention(true);
      expect(items.find((item) => item.kind === "session-held")?.resolvedAt).not.toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("holds Messages from other Threads while the Thread is held", () =>
    Effect.gen(function* () {
      const fixture = yield* withPastTurn;
      const { fake, regent, verbs, drain, thread, first, wake, linkOf } = fixture;
      fake.loseSession(first.sessionRef, yield* Clock.currentTimeMillis);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Carry on." });
      yield* drain();
      expect(yield* regent.attention()).toHaveLength(1);

      const peer = (yield* verbs.human.create({ where: { project: "alpha" }, name: "peer" }))
        .thread;
      const peerProcess = yield* wake(peer.id);
      const link = yield* linkOf(peerProcess);
      yield* link.send({ to: "worker", body: "Status?" });
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentMessages[0]).toMatchObject({ body: "Status?", outcome: "held" });
      expect(fake.processes.filter((process) => process.spec.threadId === thread.id)).toHaveLength(
        1,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("found after the process started is replaced too, and the Message redelivered", () =>
    Effect.gen(function* () {
      const fixture = yield* setupMessaging;
      const { fake, regent, verbs, drain, wake } = fixture;
      const thread = (yield* verbs.human.create({ where: { project: "alpha" }, name: "worker" }))
        .thread;
      const first = yield* wake(thread.id);
      yield* first.startTurn;
      yield* first.endTurn("completed", "Done.");
      yield* first.handled;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Next." });
      yield* drain();
      expect(first.prompts).toHaveLength(2);

      // Claude answered "No conversation found" and exited before running it.
      yield* first.failResume("Claude found no conversation to resume");
      yield* first.released;

      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      const [prompt] = fake.latest.prompts;
      expect(prompt).toContain("Claude found no conversation to resume");
      expect(prompt).toContain("Next.");
      const detail = yield* regent.show(thread.id);
      expect(detail.session.current).toBe(fake.latest.sessionRef);
      expect(detail.session.superseded).toEqual([first.sessionRef]);
      expect(yield* regent.attention()).toEqual([
        expect.objectContaining({ kind: "lost-session" }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("the Thread has moved on from delivers what it carried on the current session", () =>
    Effect.gen(function* () {
      const fixture = yield* setupMessaging;
      const { fake, regent, verbs, drain, wake } = fixture;
      const thread = (yield* verbs.human.create({ where: { project: "alpha" }, name: "worker" }))
        .thread;
      const first = yield* wake(thread.id);
      yield* first.startTurn;
      yield* first.endTurn("completed", "Done.");
      yield* first.handled;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Next." });
      yield* drain();
      expect(first.prompts).toHaveLength(2);

      // The harness moved to a new session, then found it could not resume the one it began on.
      yield* first.changeSession("/fake/sessions/switched.jsonl");
      yield* first.handled;
      yield* first.failResume("the session it began on is gone");
      yield* first.released;
      yield* drain();

      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.spec.sessionRef).toBe("/fake/sessions/switched.jsonl");
      expect(fake.latest.prompts).toEqual(["Next."]);
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("starts a session with no turns again, under its id, without seeding", () =>
    Effect.gen(function* () {
      const fixture = yield* setupMessaging;
      const { fake, regent, verbs, drain, wake } = fixture;
      const thread = (yield* verbs.human.create({ where: { project: "alpha" }, name: "worker" }))
        .thread;
      const first = yield* wake(thread.id);
      // The process exits before any turn starts.
      yield* first.exit(1);
      yield* first.released;
      yield* drain();
      expect((yield* regent.show(thread.id)).lease).toBeNull();
      fake.loseSession(first.sessionRef);

      yield* verbs.human.send({ to: { ref: thread.id }, body: "Try again." });
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts.length).toBeGreaterThan(0);
      expect(fake.latest.spec).toMatchObject({ sessionRef: first.sessionRef, mustResume: false });
      expect(fake.latest.prompts.join("\n")).not.toContain("could not be resumed");
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
