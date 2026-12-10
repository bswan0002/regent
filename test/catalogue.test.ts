/**
 * The command catalogue (#99): one typed daemon client in front of the socket. A result field
 * that does not exist fails to compile, and a result an earlier build stored replays as stored.
 */
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import type { DaemonClient } from "../src/client/DaemonClient.ts";
import { MessageSend } from "../src/headless/operations.ts";
import { statePaths } from "../src/paths.ts";
import { ThreadCreate } from "../src/threads/operations.ts";
import { accepted } from "./harness.ts";
import { makeWorld } from "./world.ts";
import { single } from "./createFixture.ts";

/** Compiles only while `SendResult` has no `deliveredAt`: `vp run typecheck` runs the check. */
export const readsAFieldTheResultLacks = (daemon: DaemonClient) =>
  daemon.dispatch(MessageSend, { body: "Hi." }, { threadId: "t" }).pipe(
    Effect.map((sent) => {
      // @ts-expect-error -- the type test: a send's result has no `deliveredAt`.
      const missing: unknown = sent.deliveredAt;
      return [sent.messageId, sent.outcome, missing];
    }),
  );

describe("the typed daemon client", () => {
  it("rejects, at compile time, a result field that does not exist", () => {
    expect(readsAFieldTheResultLacks).toBeTypeOf("function");
  });

  it.effect("replays a result an earlier build stored, every field as stored", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ projects: { alpha: "" } });
      const payload = { project: "alpha", name: "dev", overrides: { harness: "pi", model: "m" } };
      const created = accepted(
        yield* world.client.tryDispatch(ThreadCreate, payload, { commandId: "stored" }),
      );
      // The receipt as an earlier build wrote it: without a field this build added, and with
      // one it no longer declares. No migration rewrites it.
      const { next: _added, ...earlier } = created.result;
      const stored = { ...earlier, fromAnEarlierBuild: true };
      const database = new NodeSqlite.DatabaseSync(statePaths(world.stateDir).database);
      try {
        database
          .prepare("UPDATE command_receipts SET result_json = ? WHERE command_id = 'stored'")
          .run(JSON.stringify(stored));
      } finally {
        database.close();
      }

      const replayed = yield* world.client.dispatchReply(ThreadCreate, payload, {
        commandId: "stored",
      });
      expect(replayed).toEqual({ result: stored, replayed: true });
      expect(single(replayed.result).thread.name).toBe("dev");
    }).pipe(Effect.scoped),
  );
});
