/**
 * Keeps the daemon to one instance per state directory.
 *
 * Ported from t3code `apps/server/src/serverOwnership.ts` (commit 73c1866), MIT, see
 * THIRD_PARTY_NOTICES.md. The lock is an exclusive SQLite transaction on an empty file
 * that is never unlinked. The kernel releases it when the process exits, even on SIGKILL,
 * so a crashed daemon never blocks the next start and there is no stale-pid logic.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The ownership lock is a native SQLite handle held for the daemon's lifetime, as in t3code's serverOwnership.ts.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

/** Exit code of a daemon that lost the race to another. The CLI reads it as "connect to the winner". */
export const ALREADY_RUNNING_EXIT_CODE = 78;

export class DaemonAlreadyRunning extends Schema.TaggedError<DaemonAlreadyRunning>()(
  "DaemonAlreadyRunning",
  { lockPath: Schema.String },
) {
  override get message(): string {
    return `Another Regent daemon holds ${this.lockPath}. Connect to it, or run \`regent daemon stop\` first.`;
  }
}

export class OwnershipLockError extends Schema.TaggedError<OwnershipLockError>()(
  "OwnershipLockError",
  {
    lockPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not take the Regent daemon lock at ${this.lockPath}: ${String(this.cause)}`;
  }
}

const isSqliteBusy = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "errcode" in cause &&
  typeof cause.errcode === "number" &&
  (cause.errcode & 0xff) === 5;

/** Holds the lock until the scope closes. */
export const acquire = (
  lockPath: string,
): Effect.Effect<void, DaemonAlreadyRunning | OwnershipLockError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        NodeFS.closeSync(NodeFS.openSync(lockPath, "a", 0o600));
        const db = new NodeSqlite.DatabaseSync(lockPath);
        try {
          db.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;");
          return db;
        } catch (cause) {
          db.close();
          throw cause;
        }
      },
      catch: (cause) =>
        isSqliteBusy(cause)
          ? new DaemonAlreadyRunning({ lockPath })
          : new OwnershipLockError({ lockPath, cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  ).pipe(Effect.asVoid);
