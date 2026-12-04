/**
 * The TUI's link to the Daemon (#549): the client its commands go on is the one open now, and a
 * reconnect replaces it, closing the one before.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import type { DaemonClient } from "../src/client/DaemonClient.ts";
import { daemonLink } from "../src/tui/feed.ts";

const client = (name: string) => ({ name }) as unknown as DaemonClient;
const nameOf = (daemon: DaemonClient) => (daemon as unknown as { name: string }).name;

describe("daemonLink", () => {
  it.effect("hands out the client open now, and closes each one it replaced", () =>
    Effect.gen(function* () {
      const closed: Array<string> = [];
      const next: Array<string | null> = ["second", null, "third"];
      const connect = Effect.suspend(() => {
        const name = next.shift();
        if (name === null || name === undefined) return Effect.fail({ message: "no Daemon" });
        return Effect.acquireRelease(Effect.succeed(client(name)), () =>
          Effect.sync(() => closed.push(name)),
        );
      });
      const firstScope = yield* Scope.fork(yield* Effect.scope);
      yield* Scope.addFinalizer(
        firstScope,
        Effect.sync(() => closed.push("first")),
      );
      const link = yield* daemonLink({ client: client("first"), scope: firstScope }, connect);
      expect(nameOf(link.current())).toBe("first");

      yield* link.reconnect;
      expect(nameOf(link.current())).toBe("second");
      expect(closed).toEqual(["first"]);

      // A failed connect leaves the client open now in place.
      expect(yield* Effect.flip(link.reconnect)).toEqual({ message: "no Daemon" });
      expect(nameOf(link.current())).toBe("second");

      yield* link.reconnect;
      expect(nameOf(link.current())).toBe("third");
      expect(closed).toEqual(["first", "second"]);
    }).pipe(Effect.scoped),
  );
});
