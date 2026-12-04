// @effect-diagnostics nodeBuiltinImport:off -- Fixtures make real state directories and socket paths.
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Database from "../src/daemon/Database.ts";
import { migrations } from "../src/daemon/migrations.ts";
import { statePaths } from "../src/paths.ts";
import { REGENT_ROOT } from "../src/regentFiles.ts";
import { BUILD_VERSION, PROTOCOL_VERSION } from "../src/protocol.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";

const daemonPath = () => process.env["PATH"];

describe("Daemon", () => {
  it.effect("reports pid, version, and Thread count over the socket", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const daemon = yield* bootDaemon({ stateDir });
      const client = yield* connect(daemon.socketPath);
      const status = yield* client.status;
      expect(status).toEqual({
        type: "status",
        pid: process.pid,
        protocol: PROTOCOL_VERSION,
        build: BUILD_VERSION,
        threads: 0,
        // Its own PATH, which doctor checks git and wt on (#497).
        path: daemonPath(),
        // Where its Threads load the adapters from, which doctor checks (#555).
        root: REGENT_ROOT,
        // The roots its attached TUIs were launched from, which upgrade keeps (#590): none yet.
        attachRoots: [],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a handshake with a mismatched protocol version, naming the fix", () =>
    Effect.gen(function* () {
      const daemon = yield* bootDaemon({ stateDir: yield* tempStateDir });
      const error = yield* Effect.flip(
        connect(daemon.socketPath, { protocol: PROTOCOL_VERSION + 1 }),
      );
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
      const status = yield* client.status;
      expect(status).toMatchObject({ type: "status", build: BUILD_VERSION });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start while another daemon holds the state directory", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* bootDaemon({ stateDir });
      const error = yield* Effect.flip(Effect.scoped(bootDaemon({ stateDir })));
      expect(error._tag).toBe("DaemonAlreadyRunning");
    }).pipe(Effect.scoped),
  );

  it.effect("starts again on the same state directory after the first daemon stops", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* Effect.scoped(bootDaemon({ stateDir }));
      const daemon = yield* bootDaemon({ stateDir });
      const client = yield* connect(daemon.socketPath);
      expect(yield* client.status).toMatchObject({ type: "status" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses to start when the socket path is too long for a Unix socket, naming the path and limit",
    () =>
      Effect.gen(function* () {
        const stateDir = NodePath.join(
          yield* tempStateDir,
          "a-state-directory-name-long-enough-".repeat(3),
        );
        const error = yield* Effect.flip(Effect.scoped(bootDaemon({ stateDir })));
        expect(error._tag).toBe("SocketPathTooLong");
        expect(error.message).toContain(NodePath.join(stateDir, "daemon.sock"));
        expect(error.message).toMatch(/\b10[37] bytes\b/);
        expect(error.message).toContain("REGENT_STATE_DIR");
      }).pipe(Effect.scoped),
  );

  it.effect("refuses to start on a damaged database, saying how to recover", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      NodeFS.writeFileSync(
        statePaths(stateDir).database,
        "this is not a SQLite database, just text padded out ".repeat(100),
      );

      const error = yield* Effect.flip(Effect.scoped(bootDaemon({ stateDir })));
      expect(error._tag).toBe("DatabaseDamaged");
      expect(error.message).toContain(statePaths(stateDir).database);
      expect(error.message).toContain("-wal");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start on a database schema newer than its own", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* Effect.scoped(bootDaemon({ stateDir }));
      // A newer regent recorded a migration this build does not know.
      const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database);
      db.exec(
        "INSERT INTO regent_migrations (migration_id, name) VALUES (9999, 'from_the_future')",
      );
      db.close();

      const error = yield* Effect.flip(Effect.scoped(bootDaemon({ stateDir })));
      expect(error._tag).toBe("DatabaseTooNew");
      expect(error.message).toContain("9999");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start on a database that ran a later migration but not this one", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* Effect.scoped(bootDaemon({ stateDir }));
      // The Migrator would never run it: it runs only ids above the highest one recorded.
      const [skipped] = Object.keys(migrations).slice(-2);
      const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database);
      db.prepare("DELETE FROM regent_migrations WHERE migration_id = ?").run(
        Number(skipped?.split("_")[0]),
      );
      db.close();

      const error = yield* Effect.flip(Effect.scoped(bootDaemon({ stateDir })));
      expect(error._tag).toBe("DatabaseSkipsMigrations");
      expect(error.message).toContain(statePaths(stateDir).database);
      expect(error.message).toContain(`but not ${skipped}`);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start on a database that ran another migration under one's number", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      yield* Effect.scoped(bootDaemon({ stateDir }));
      const [taken] = Object.keys(migrations).slice(-2);
      const id = Number(taken?.split("_")[0]);
      const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database);
      db.prepare("UPDATE regent_migrations SET name = 'other_branch' WHERE migration_id = ?").run(
        id,
      );
      db.close();

      const error = yield* Effect.flip(Effect.scoped(bootDaemon({ stateDir })));
      expect(error._tag).toBe("DatabaseSkipsMigrations");
      expect(error.message).toContain(`${taken} (it ran ${id}_other_branch in its place)`);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "syncs each commit to the drive, so it survives a power cut, unless opened for tests",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* tempStateDir;
        // SQLite's synchronous setting: 2 is FULL, 1 is NORMAL. fullfsync is 1 when on.
        const sync = (durability?: Database.Durability) =>
          Effect.gen(function* () {
            const sql = yield* Database.open(statePaths(stateDir).database, () => {}, durability);
            const [synchronous] = yield* sql<{ readonly synchronous: number }>`PRAGMA synchronous`;
            const [fullfsync] = yield* sql<{ readonly fullfsync: number }>`PRAGMA fullfsync`;
            return { synchronous: synchronous?.synchronous, fullfsync: fullfsync?.fullfsync };
          }).pipe(Effect.scoped);

        expect(yield* sync()).toEqual({ synchronous: 2, fullfsync: 1 });
        expect(yield* sync("power-cut")).toEqual({ synchronous: 2, fullfsync: 1 });
        expect(yield* sync("crash")).toEqual({ synchronous: 1, fullfsync: 0 });
      }).pipe(Effect.scoped),
  );
});
