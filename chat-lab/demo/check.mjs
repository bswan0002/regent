// Offline through-mode smoke check. Every assertion uses socket events or the Daemon drain.
import * as NodeAssert from "node:assert/strict";

export function check(Effect, Stream, causeIdOf, { world, atlas, editor, run }, rows) {
  return Effect.gen(function* () {
    const status = yield* run("status");
    NodeAssert.deepEqual(status.attention.sort(), [
      "approval-pending",
      "message-to-human",
      "question-unanswered",
    ]);
    const chat = world.subscribe("thread.chat", { threadId: atlas.id });
    const initial = yield* chat.pipe(Stream.take(3), Stream.runCollect);
    NodeAssert.deepEqual(
      initial.map((e) => e.type),
      ["recorded", "live", "native"],
    );
    const native = initial[2];
    NodeAssert.equal(native.warning, undefined);
    NodeAssert.equal(native.items.length, Math.min(rows + 1, 64));
    NodeAssert.match(native.items.at(-1).text, /24 checks passed/);
    if (rows >= 64) {
      const earlier = yield* world
        .subscribe("thread.chat", {
          threadId: atlas.id,
          page: { session: native.session, native: native.before },
        })
        .pipe(Stream.runCollect);
      const ids = [...earlier[0].items, ...native.items].map((i) => i.id);
      NodeAssert.equal(new Set(ids).size, ids.length);
      NodeAssert.equal(ids.length, Math.min(rows + 1, 128));
    }
    const { prompts } = yield* run("answer");
    NodeAssert.equal(prompts.brief, 2);
    const item = (yield* world.regent.attention()).find((i) => i.kind === "approval-pending");
    const approvalId = causeIdOf(item.id, "approval");
    yield* world.dispatch(
      "approval.answer",
      { approvalId, decision: "deny", reason: "Demo only." },
      editor.id,
    );
    yield* world.drain();
    const accepted = yield* run("status");
    NodeAssert.deepEqual(accepted.attention, ["message-to-human"]);
    NodeAssert.equal(accepted.approvals[0].decision, "deny");
    yield* run("stream");
    let deltas = 0,
      running = false,
      done = false,
      final = false;
    yield* chat.pipe(
      Stream.takeUntil(
        (event) =>
          event.type === "recorded" &&
          event.items.some((item) => item.text.includes("Fixture reply")),
      ),
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type === "live") {
            if (event.items.some((i) => i.status === "streaming")) deltas++;
            if (event.items.some((i) => i.status === "running")) running = true;
            if (event.items.some((i) => i.kind === "tool" && i.status === "done")) done = true;
          } else if (
            event.type === "recorded" &&
            event.items.some((i) => i.text.includes("Fixture reply"))
          )
            final = true;
        }),
      ),
    );
    NodeAssert.ok(running && done && final && deltas > 1);
    return {
      event: "checked",
      rows,
      running,
      done,
      deltas,
      final,
      approval: "denied",
      question: "answered",
    };
  });
}
