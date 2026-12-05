/**
 * `regent list --descendants-of` and `regent list --watch` (#491), run in-process against a daemon
 * with fake pi children: the watch prints the list, then prints it again each time it changes, and
 * ends when stdout closes.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { PrintedLine } from "./cliInProcess.ts";
import { makeCli } from "./cliInProcess.ts";
import { type DelegateFixture, piTurn, setupDelegate, single } from "./delegateFixture.ts";

/** The user delegates a task to a new Thread `name`, under `parent` when given. */
const delegate = (fixture: DelegateFixture, name: string, parent?: string) =>
  Effect.gen(function* () {
    const result = single(
      (yield* fixture.world.verbs.human.delegate({
        where: { project: "alpha" },
        task: `Task ${name}.`,
        name,
        ...(parent === undefined ? {} : { parent: { ref: parent } }),
      })).delegated,
    );
    yield* fixture.world.drain();
    return result.thread.id;
  });

/** The names of the Threads in one `--watch --json` line. */
const names = (line: PrintedLine) => {
  expect(line.to).toBe("stdout");
  return (JSON.parse(line.text) as { threads: ReadonlyArray<{ name: string }> }).threads.map(
    (thread) => thread.name,
  );
};

describe("regent list --descendants-of", () => {
  it.effect("lists a Thread's children and their children, and not the Thread itself", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* delegate(fixture, "lead");
      const child = yield* delegate(fixture, "child", lead);
      yield* delegate(fixture, "grandchild", child);
      yield* delegate(fixture, "other");

      const listed = yield* makeCli(fixture.world).json(["list", "--descendants-of", "alpha/lead"]);
      expect(listed.threads.map((thread: { name: string }) => thread.name)).toEqual([
        "child",
        "grandchild",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("regent list --watch", () => {
  it.effect(
    "prints the list as one JSON line, then again each time it changes, and only then",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const lead = yield* delegate(fixture, "lead");
        const watch = yield* makeCli(fixture.world).start([
          "list",
          "--watch",
          "--json",
          "--descendants-of",
          lead,
        ]);
        const printed: Array<PrintedLine> = [yield* watch.next];
        expect(JSON.parse(printed[0]!.text)).toEqual({
          project: null,
          threads: [],
          problems: [],
          settledHidden: 0,
        });
        // The CLI reads the daemon over its socket, so a line may come after a drain: read until
        // the one expected. The children's turns print lines of their own as their states change.
        const until = (expected: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            for (;;) {
              const line = yield* watch.next;
              printed.push(line);
              if (JSON.stringify(names(line)) === JSON.stringify(expected)) return;
            }
          });

        const child = yield* delegate(fixture, "child", lead);
        yield* until(["child"]);
        yield* delegate(fixture, "grandchild", child);
        yield* until(["child", "grandchild"]);
        // A Thread outside the list changes nothing in it.
        yield* delegate(fixture, "other");
        // Archiving stops the children first, so the line with neither comes last.
        yield* fixture.world.regent.archive(child);
        yield* until([]);

        const texts = printed.map((line) => line.text);
        expect(texts.filter((text, index) => text === texts[index - 1])).toEqual([]);
        expect(texts.filter((text) => text.includes('"other"'))).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("in text, prints the table again after a blank line", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const watch = yield* makeCli(fixture.world).start(["list", "--watch", "--project", "alpha"]);
      expect(yield* watch.next).toEqual({ to: "stdout", text: "No Threads in project alpha." });

      yield* delegate(fixture, "lead");
      expect(yield* watch.next).toEqual({ to: "stdout", text: "" });
      expect((yield* watch.next).text).toMatch(/^NAME +PROJECT.*\nlead +alpha +pi /);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a Thread out once it is settled, and counts it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const advisor = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "advisor",
      })).thread;
      const watch = yield* makeCli(fixture.world).start(["list", "--watch", "--project", "alpha"]);
      expect((yield* watch.next).text).toMatch(/^NAME +PROJECT.*\nadvisor +alpha +pi /);

      yield* fixture.world.verbs.human.settle({ thread: { ref: advisor.id } });
      expect(yield* watch.next).toEqual({ to: "stdout", text: "" });
      expect(yield* watch.next).toEqual({ to: "stdout", text: "No Threads in project alpha." });
      expect(yield* watch.next).toEqual({
        to: "stdout",
        text: "1 settled Thread hidden; --settled lists it.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "with --descendants-of, as the Claude band runs it, drops a settled child and shows it again when a Message wakes it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const lead = yield* delegate(fixture, "lead");
        const child = yield* delegate(fixture, "child", lead);
        yield* piTurn(yield* fixture.world.processOf(fixture.world.pi, child), "Done.");
        yield* fixture.world.drain();
        const watch = yield* makeCli(fixture.world).start([
          "list",
          "--watch",
          "--json",
          "--descendants-of",
          lead,
        ]);
        const until = (expected: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            for (;;) {
              if (JSON.stringify(names(yield* watch.next)) === JSON.stringify(expected)) return;
            }
          });
        yield* until(["child"]);

        yield* fixture.world.verbs.human.settle({ thread: { ref: child } });
        yield* until([]);
        yield* fixture.world.verbs.human.send({ to: { ref: child }, body: "One more thing." });
        yield* fixture.world.drain();
        yield* until(["child"]);
      }).pipe(Effect.scoped),
  );

  it.effect("exits 0 when stdout closes", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const closed = yield* Deferred.make<void>();
      const watch = yield* makeCli(fixture.world).start(["list", "--watch", "--json"], {
        stdoutClosed: Deferred.await(closed),
      });
      yield* watch.next;

      yield* Deferred.succeed(closed, undefined);
      expect(yield* watch.result).toMatchObject({ code: 0, stderr: "" });
    }).pipe(Effect.scoped),
  );
});
