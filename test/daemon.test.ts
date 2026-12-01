import { describe, expect, it } from "@effect/vitest";
import * as NodeSqlite from "node:sqlite";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { BUILD_VERSION, PROTOCOL_VERSION } from "../src/protocol.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";

describe("Daemon", () => {
  it.effect("reports pid, version, and Thread count over the socket", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const daemon = yield* bootDaemon({ stateDir });
      const client = yield* connect(daemon.socketPath);
      const status = yield* client.request({ type: "status" });
      expect(status).toEqual({
        type: "status",
        pid: process.pid,
        protocol: PROTOCOL_VERSION,
        build: BUILD_VERSION,
        threads: 0,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a handshake with a mismatched protocol version, naming the fix", () =>
    Effect.gen(function* () {
      const daemon = yield* bootDaemon({ stateDir: yield* tempStateDir });
      const error = yield* Effect.flip(connect(daemon.socketPath, { protocol: PROTOCOL_VERSION + 1 }));
      expect(error._tag).toBe("HandshakeRejected");
      if (error._tag !== "HandshakeRejected") return;
      expect(error.error.code).toBe("protocol_mismatch");
      expect(error.error.message).toContain(`protocol ${PROTOCOL_VERSION}`);
      expect(error.error.message).toContain(`protocol ${PROTOCOL_VERSION + 1}`);
    }).pipe(Effect.scoped),
  );

  it.effect("accepts a client with another build of the same protocol", () =>
    Effect.gen(function* () {
      const daemon = yield* bootDaemon({ stateDir: yield* tempStateDir });
      const client = yield* connect(daemon.socketPath, { build: "0.0.0-other" });
      const status = yield* client.request({ type: "status" });
      expect(status).toMatchObject({ type: "status", build: BUILD_VERSION });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start while another Daemon holds the state directory", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* bootDaemon({ stateDir });
      const error = yield* Effect.flip(Effect.scoped(bootDaemon({ stateDir })));
      expect(error._tag).toBe("DaemonAlreadyRunning");
    }).pipe(Effect.scoped),
  );

  it.effect("starts again on the same state directory after the first Daemon stops", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* Effect.scoped(bootDaemon({ stateDir }));
      const daemon = yield* bootDaemon({ stateDir });
      const client = yield* connect(daemon.socketPath);
      expect(yield* client.request({ type: "status" })).toMatchObject({ type: "status" });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start on a database schema newer than its own", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* Effect.scoped(bootDaemon({ stateDir }));
      // A newer regent recorded a migration this build does not know.
      const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "regent.sqlite"));
      db.exec("INSERT INTO regent_migrations (migration_id, name) VALUES (9999, 'from_the_future')");
      db.close();

      const error = yield* Effect.flip(Effect.scoped(bootDaemon({ stateDir })));
      expect(error._tag).toBe("DatabaseTooNew");
      expect(error.message).toContain("9999");
    }).pipe(Effect.scoped),
  );
});
