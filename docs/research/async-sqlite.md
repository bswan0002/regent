# SQLite off the Daemon's event loop: which client, and is t3code's sound to copy?

Written 2026-11-30. t3code was read at commit 73c1866; `t3code:path:line` citations are relative to its repo root. The client is `packages/shared/src/nodeSqliteClient.ts` (1,153 lines) and its tests are `packages/shared/src/nodeSqliteClient.test.ts` (1,050 lines, 30 test cases). regent's side is the `daemon-skeleton` branch, whose commit dfa24d3 ("Port t3code's worker-thread SQLite client") already contains the port as `src/sqlite/NodeSqliteClient.ts`. Its header says the code is verbatim. The measurements in "What blocks, and for how long" were taken on Ben's machine (Apple M1 Pro, internal SSD, Node 24.21.0, SQLite 3.53.4).

## Verdict

**Port it. The client is sound, and the decision stands, but not for the reason given.** At regent's load on a healthy SSD, the plain main-thread client (`@effect/sql-sqlite-node`) would block the event loop for about 0.05 ms per command. A WAL checkpoint every hundred or so commands would add a 4–11 ms block. No hook would ever time out on that. The worker client is insurance against the cases the sources and t3code's field reports describe: a disk that stalls for seconds, and SQLite's busy handler sleeping on the main thread while another process holds the write lock. In both cases the main-thread client freezes every socket client and every timer. The worker client freezes only the writes. That insurance is cheap here: about 0.15 ms of message passing per command, and code that is already written, tested, and fixed in production.

Copy it nearly verbatim, with four changes:

1. **Require Node ≥ 24.15.** Earlier Node 24 releases bundle a SQLite that has the WAL-reset corruption bug. t3code's design runs a second connection that checkpoints while the writer commits, and that is exactly the bug's trigger. 24.15 is also the release where `node:sqlite` became a release candidate.
2. **Make a dead writer worker fatal to the Daemon.** The client never replaces a dead writer, so every later write fails while the process keeps running. t3code does nothing about that. regent should exit and let the next client start a fresh Daemon.
3. **Roll back after a failed COMMIT.** t3code's client omits the `onCommitFailure` hook that Effect's own SQLite helper supplies, so a failed COMMIT can leave the writer inside an open transaction.
4. **Rename the `@t3tools/...` service keys** to regent's own names.

Nothing found here argues for `better-sqlite3`, the `sqlite3` package, or `@libsql/client` instead.

## How each option works

### `node:sqlite` itself

`DatabaseSync` "represents a single connection to a SQLite database. All APIs exposed by this class execute synchronously" ([Node 24 docs](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)). The module is "Stability: 1.2 - Release candidate" since v24.15.0 and v25.7.0. It left the `--experimental-sqlite` flag in v22.13.0 and v23.4.0 (same page). The only promise-returning function is `sqlite.backup()`. The constructor has a `timeout` option (the busy timeout, added in v24.0.0).

An async API is proposed but not merged. Issue [nodejs/node#54307](https://github.com/nodejs/node/issues/54307) ("sqlite async API", open since 2024-08) asks for one "to avoid blocking the event loop on lookups that require IO". The implementation PR [nodejs/node#62015](https://github.com/nodejs/node/pull/62015) ("sqlite: add batched async Database API") has been open since 2026-02 and was last updated 2026-10-21. It dispatches batched operations to the libuv thread pool with a strict FIFO queue per connection. Separately, Node 27 nightlies rename `DatabaseSync` to `Database`, and `DatabaseSync` becomes "a deprecated alias … See DEP0210" ([v27 nightly sqlite.md](https://nodejs.org/download/nightly/v27.0.0-nightly202610259b5d938fad/docs/api/sqlite.md)). t3code's worker source calls `DatabaseSync`, so that name will eventually need changing. regent should not wait for #62015. It is unmerged, unreleased, and would land behind a stability flag.

### `worker_threads`

The Node docs say workers "are useful for performing CPU-intensive JavaScript operations. They do not help much with I/O-intensive work. The Node.js built-in asynchronous I/O operations are more efficient than Workers can be" ([worker_threads](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html)). That advice assumes the I/O already has an async API. `node:sqlite` has none, so a worker is the only way to keep its blocking calls off the event loop. `postMessage` copies values with the HTML structured clone algorithm, and "the message object is cloned immediately". A `SharedArrayBuffer` "is accessible from either thread" (same page). `unref()` lets the process exit while the worker is idle. With `eval: true`, a string is run as the worker's script.

The cost of one round trip, measured with a bare worker that answers `SELECT 1`: **p50 0.014 ms, p99 0.3 ms**, and one outlier of 15–17 ms during worker warm-up.

### `better-sqlite3`

The README calls its synchronous API "better concurrency than an asynchronous API... yes, you read that correctly". It says node-sqlite3 "uses asynchronous APIs for tasks that are either CPU-bound or serialized", which causes "mutex thrashing", and that "no amount of asynchronicity will save you from SQLite's serialized nature" ([README](https://github.com/WiseLibs/better-sqlite3)). Its [threads doc](https://github.com/WiseLibs/better-sqlite3/blob/HEAD/docs/threads.md) says to use worker threads only "if you need to perform very slow queries". It sketches a pool with one worker per CPU, a shared job queue, and a replacement worker on crash. Node's own maintainers point to that doc in #54307.

It has the same threading model as `node:sqlite` but is a native addon (13.2.0, 2026-11-14 on npm). It has no Effect 4 client. regent would gain nothing over the built-in module and would take on a native build.

### `sqlite3` (node-sqlite3)

The library is asynchronous. Each call is queued as Node-API async work (`napi_create_async_work`, `src/macros.h:147` in sqlite3 6.0.1), which runs on the libuv thread pool. The repository was **archived on 2026-07-01**, and its README is headed "⛔ [DEPRECATED] node-sqlite3 … currently unmaintained" ([TryGhost/node-sqlite3](https://github.com/TryGhost/node-sqlite3)). It is ruled out.

### `@libsql/client` and `libsql`

For a local file, `@libsql/client` opens the `libsql` native package (`import Database from "libsql"`) and runs `prepare`/`all`/`run` synchronously inside an `async` function ([`sqlite3.ts`](https://github.com/tursodatabase/libsql-client-ts/blob/main/packages/libsql-client/src/sqlite3.ts)). The Promise does not move the work off the event loop. `libsql-js` "aims to be compatible with better-sqlite3", is "actively maintained, but new features are being developed in Turso", and recommends Turso for new projects ([libsql-js](https://github.com/tursodatabase/libsql-js)). `@effect/sql-libsql` 4.1.7 wraps it. It offers regent nothing that `node:sqlite` lacks.

### Effect's SQLite clients (all 4.1.x, published 2026-11-27)

- **`@effect/sql-sqlite-node`**: built on `node:sqlite`'s `DatabaseSync` (`src/SqliteClient.ts:36`, `:154` in 4.1.6). It has one connection serialized by `Client.makeSqliteAcquirers` with a one-permit `Semaphore` (`:345-361`). Its own module doc says: "Busy waits block the Node.js event loop because `node:sqlite` is synchronous" (`:1-16`). This is what regent used before the port.
- **`@effect/sql-sqlite-wasm`**: wa-sqlite in the browser. Its worker-backed mode talks to an OPFS worker over a `MessagePort` (`src/SqliteClient.ts:304-392`, `src/OpfsWorker.ts`). It is browser-only and does not apply.
- **`@effect/sql-sqlite-bun`**: Bun's `bun:sqlite`. ADR-0009 rules out Bun.
- **No Node worker-thread variant exists** in the Effect ecosystem. t3code's client fills that gap.

### Generic worker pools

better-sqlite3's threads doc is the reference design. A pool of interchangeable workers suits read-only queries. It cannot carry a transaction, because every statement of a transaction must run on the same connection. A write client needs one writer bound to one worker for the life of each transaction. t3code's client does that ("Bind transactions to one worker", `t3code:packages/shared/src/nodeSqliteClient.ts:360`).

## What blocks, and for how long, at regent's load

### What the SQLite docs say

- **Commits in WAL mode with `synchronous = NORMAL` do not fsync.** "Writers sync the WAL on every transaction commit if PRAGMA synchronous is set to FULL but omit this sync if PRAGMA synchronous is set to NORMAL", and "with PRAGMA synchronous set to NORMAL, the checkpoint is the only operation to issue an I/O barrier or sync operation" ([wal.html §2.3](https://www.sqlite.org/wal.html)). The cost is durability: "A transaction committed in WAL mode with synchronous=NORMAL might roll back following a power loss or system crash. Transactions are durable across application crashes" ([pragma synchronous](https://www.sqlite.org/pragma.html#pragma_synchronous)).
- **Checkpoints are the slow step, and they run on the committing thread.** SQLite checkpoints automatically "whenever a COMMIT occurs that causes the WAL file to be 1000 pages or more in size". The checkpoint "will be run automatically by the same thread that does the COMMIT that pushes the WAL over its size limit … an occasional COMMIT (those that trigger a checkpoint) to be much slower." The doc also gives the fix: "disable automatic checkpointing and run the periodic checkpoints in a separate thread" ([wal.html §2.3, §3.1](https://www.sqlite.org/wal.html)). All automatic checkpoints are PASSIVE, and "the busy-handler callback is never invoked in this mode" ([pragma wal_checkpoint](https://www.sqlite.org/pragma.html#pragma_wal_checkpoint)).
- **On macOS a plain fsync does not flush the drive cache.** `checkpoint_fullfsync` makes checkpoints use `F_FULLFSYNC`, and "only Mac OS-X supports F_FULLFSYNC" ([pragma checkpoint_fullfsync](https://www.sqlite.org/pragma.html#pragma_checkpoint_fullfsync)). t3code and regent both turn it on (`t3code:apps/server/src/persistence/Sqlite.ts:83-84`).
- **The busy handler sleeps in the calling thread.** `sqlite3_busy_timeout` "sets a busy handler that sleeps for a specified amount of time when a table is locked … until at least 'ms' milliseconds of sleeping have accumulated" ([c3ref/busy_timeout](https://www.sqlite.org/c3ref/busy_timeout.html)). `node:sqlite` is synchronous, so with `busy_timeout = 5000` a write that meets another connection's lock can freeze the event loop for up to 5 s. Effect's own client says the same (above), and t3code has a test for it: "A writer on the event loop sleeps in SQLite's busy handler here" (`t3code:packages/shared/src/nodeSqliteClient.test.ts:412-430`). With one connection inside the Daemon, the only source of lock contention is another process opening the file, such as Ben running the `sqlite3` CLI or a backup tool.
- **A long reader stops checkpoints.** "A long-running read transaction can prevent a checkpointer from making progress" ([wal.html §2.2](https://www.sqlite.org/wal.html)). The WAL then grows. That costs disk space and read speed, not event-loop time.

### Measured on Ben's machine

The test ran 3,000 regent-shaped commands, each one `BEGIN IMMEDIATE` plus 7 statements plus `COMMIT`: a receipt insert, three event inserts with `RETURNING`, a projection upsert, an outbox insert, and a receipt update. Payloads were about 400 bytes. The database was in WAL mode with `checkpoint_fullfsync = ON`. The script was a throwaway `node:sqlite` benchmark. It was not committed, but the setup above is enough to repeat it.

| Setup                                          | Per command   | p99     | Worst   | Commands > 5 ms                        |
| ---------------------------------------------- | ------------- | ------- | ------- | -------------------------------------- |
| Main thread, `NORMAL`, default autocheckpoint  | 0.04 ms (p50) | 4.0 ms  | 10.9 ms | 22 of 3,000                            |
| Main thread, `NORMAL`, autocheckpoint off      | 0.06 ms       | 0.5 ms  | 5.0 ms  | 0                                      |
| Main thread, `FULL` (macOS plain fsync)        | 0.07 ms       | 4.1 ms  | 9.7 ms  | 21                                     |
| Main thread, `FULL` + `fullfsync = ON`         | 4.1 ms        | 11.6 ms | 26 ms   | 612                                    |
| Worker, one round trip per statement, `NORMAL` | 0.15 ms       | 3.9 ms  | 11.0 ms | (event loop never blocked over 1.1 ms) |

What the table shows:

- The 4–11 ms spikes are the automatic checkpoints. Turning autocheckpoint off removes them. A fixed-size command wrote about 7 WAL pages here, so a checkpoint came about every 140 commands. On the main thread each checkpoint blocks the loop. In the worker the loop's worst lag stayed at 1.1 ms.
- `FULL` without `fullfsync` costs almost nothing on macOS, because it flushes nothing to the medium. True per-commit durability (`fullfsync`) costs about 4 ms per commit. That is too much on the main thread and acceptable in a worker.
- The worker client's overhead is about 0.1 ms per command, roughly nine round trips of 0.014 ms each.

regent's load is a handful of commands per agent turn, so a few hundred per hour. On a healthy SSD the main thread would see a sub-millisecond block per command and a ~10 ms block about every half hour. Hooks have seconds of budget: Claude Code's default `command` hook timeout is 600 s, or 30 s on `UserPromptSubmit` ([hooks docs](https://code.claude.com/docs/en/hooks)), and regent's hook can set its own socket timeout. **On a healthy disk the main-thread client would never lose a turn boundary.**

### What t3code saw in the field

t3code's stalls were not about healthy disks:

- Issue [#30065](https://github.com/pingdotgg/t3code/issues/30065) (Mac mini, 14.4 GB database) recorded event-loop stalls of 7–40 s and `sql.transaction` spans up to 126 s. "A plain `PRAGMA auto_vacuum` took 115 s in the server, and 0.05 s from the `sqlite3` CLI on the same file at the same time." The stalls got worse when agents ran CPU-heavy tools. The issue says "on one machine it happened 146 times in a single day, and 29 of those freezes were long enough (over 15 seconds) to disconnect clients" ([PR #35728](https://github.com/pingdotgg/t3code/pull/35728)).
- In PR #35728's slow-disk test (a disk slowed with `strace`, 500 small writes at 50/s), main had a worst event-loop delay of 134 ms on a normal disk and **3,001 ms** when some writes stuck for 3 s. The writer worker kept both at 2–3 ms. The stuck writes still took about 3 s: "Writes still had to wait for the stuck disk, but everything else kept working."
- Earlier fixes moved checkpoints ([PR #19324](https://github.com/pingdotgg/t3code/pull/19324): "A slow flush blocked the event loop") and large reads ([PR #19226](https://github.com/pingdotgg/t3code/pull/19226): whole-thread-list reads took seconds on large databases) off the main thread before the writer moved.

**What this means for regent.** regent's database will be small, and its transactions are tiny, so t3code's large-read and large-database stalls will not happen here. The stall that can happen is a stuck fsync or a stuck write on a busy or failing disk, or busy-handler sleep while an outside process holds the lock. The worker client does not make those writes faster. A hook whose command commits during a 3 s stall still waits 3 s. What the client prevents is the stall spreading to every other client, to the socket's accept loop, and to the Daemon's supervision timers (turn timeouts, Lease release, retries). That is worth having in a process meant to run for days. It is not a fix for hook loss: the hook's own timeout has to be generous for that.

## t3code's client

### How it works

- **Three kinds of connection.** There is one writer worker (`role: "writer"`), a pool of four lazily started read-only reader workers (`READER_POOL_SIZE = 4`, `:355`), and one checkpoint worker (`:669-782`). Each worker opens its own `DatabaseSync` from an inline `eval` worker script (`:200-304`). The inline script is deliberate, so that bundles and single-executable builds work (`:199`). Theo's note on PR #19324: "the cost to 'do it right' is not worthwhile."
- **One message per statement.** Each `execute` posts `{id, sql, params, …}` and waits for a reply keyed by `id` (`:448-492`). A transaction is `BEGIN IMMEDIATE`, then N statement messages, then `COMMIT`, all on the same worker. The connection-level semaphore holds the writer for the whole transaction (`:929`, `:1082-1112`). The client passes `beginTransaction: "BEGIN IMMEDIATE"` to avoid `SQLITE_BUSY_SNAPSHOT` (`:1120-1121`). Nested savepoints are not sent on their own. They ride along with the next statement, so an empty savepoint costs no round trip (`:377-378`, `:509-524`).
- **Large results stream in batches.** The worker posts 16,384-row or 8 MB batches. A `SharedArrayBuffer` plus `Atomics.wait` allow only one unacknowledged batch at a time (`:274-287`, `:429-434`).
- **Cancellation.** A write already posted is `Effect.uninterruptible`: "A posted write runs to the end … the caller and its lock must not move on while the worker is still applying it." Reads stay cancellable (`:489-491`). The write case is tested at `test.ts:433`.
- **Errors.** The worker serializes `{message, code, errcode, errstr}`. The client rebuilds an `Error` and maps it with Effect's `classifySqliteError`. It copies `errcode` to `errno`, because node:sqlite reports the code under `errcode` (`:146-156`, `:314-349`). After a failed step the worker calls `iterator.return()` and evicts the cached statement, because "an active write blocks every later COMMIT" (`:294-301`).
- **Routing.** Reads go to a reader only when wrapped in `readOnly(...)` and not inside a write transaction. Otherwise they use the writer (`:983-1022`). A reader that fails to start turns the pool off, sends reads to the writer, and retries with backoff up to 1 minute. A non-WAL database disables it permanently (`:607-667`).
- **Dead workers.** A reader that dies fails its in-flight reads, and the next read starts a new reader. A writer that dies is never replaced: "A replacement writer would lose the pragmas callers set on it, such as foreign_keys" (`:379-380`). Every later write fails with the exit message (`:564-567`). An in-flight `ROLLBACK` is treated as successful (`:450-457`).
- **Checkpoints.** With a writer worker, the client sets the writer's `wal_autocheckpoint` to 10,000 frames as a backstop (`:943-951`). After each write it pings the checkpoint worker, at most once per event-loop turn (`:771-781`). That worker counts frames with `PRAGMA wal_checkpoint(NOOP)` and runs `PASSIVE` past 1,000 frames, or after 100 ms of idle (`:683-705`). If SQLite is older than 3.51 (no `NOOP`), the checkpoint worker is skipped and the writer checkpoints for itself (`:734-738`).
- **Shutdown.** The writer gets a `close` message, so SQLite can checkpoint and remove the WAL, which terminating would skip (`:242-248`, `:543-557`).
- **In-memory databases skip all of this.** `:memory:` uses an in-process `DatabaseSync` behind a one-permit semaphore (`:790-927`, `:930`). Tests on `:memory:` therefore never exercise the worker path.

### Size and tests

The client is 1,153 lines. The tests are 1,050 lines and 30 cases. They mock `node:worker_threads` to record, silence, or fail workers (`test.ts:33-53`). They cover a waiting write that leaves the loop free (`:412`), an interrupted in-flight write (`:433`), savepoint coalescing (`:250`), batch transfer (`:200`), reader fallback and backoff (`:665`, `:798`), a non-SQLite file (`:891`), and WAL trimming while an outside reader pins the WAL (`:993`). The server adds 5 cases in `apps/server/src/persistence/Sqlite.test.ts`.

### History and maturity

The file has 38 commits. Reads moved to a worker on 2026-10-14 (#19226) and checkpoints the same day (#19324). Writes moved on 2026-11-13 (#35728). That writer path is 17 days old at the pinned commit, and in its first week it got five follow-up fixes:

- batched result transfer (#36067);
- the statement left active after a failed step (#36635);
- reader-pool recovery (#30818, #27979);
- savepoints carried with the next statement (#38544).

No commits touched the file between 73c1866 and today ([commits API](https://api.github.com/repos/pingdotgg/t3code/commits?path=packages/shared/src/nodeSqliteClient.ts)). One design lesson is recorded in PR #19226: an earlier attempt to move all SQLite into a worker "changed timing across orchestration: about 18 server tests failed, and the order in which a user message and an agent-queued message became runs changed". regent starts on the worker, so it has no old ordering to preserve. Its engine still has to stay correct with commits that finish asynchronously.

### Weaknesses and regent-specific mismatches

1. **The SQLite version on older Node 24 releases is unsafe for this design.** The WAL-reset bug "only affects databases in WAL mode when there are two or more database connections open on the same file, in separate threads or processes, and when those two connections attempt to write or checkpoint at the same instant". It is present "from 3.7.0 … through 3.51.2" and fixed in 3.51.3 ([wal.html §11](https://www.sqlite.org/wal.html#walresetbug)). SQLite calls it rare, but t3code's writer-plus-checkpoint-worker arrangement is exactly that pattern. Node's bundled SQLite by release ([CHANGELOG_V24](https://github.com/nodejs/node/blob/main/doc/changelogs/CHANGELOG_V24.md)):
   - 24.6–24.13 bundle 3.50.4, which has no `NOOP`, so the checkpoint worker is off and only reader/writer races apply;
   - 24.14 bundles 3.51.0–3.51.2, where the checkpoint worker turns on and the bug is unpatched;
   - 24.15 bundles 3.51.3, the fixed version.

   regent's `engines` says `>=24.10`, and `checkNodeSqliteCompat` accepts any 24.x (`:129-144`). **Raise both to ≥ 24.15.** (t3code's own server has the same gap: `"node": "^22.16 || ^23.11 || >=24.10"`, `t3code:apps/server/package.json:106-107`.)

2. **A dead writer leaves a zombie Daemon.** After the writer exits, every write fails for the rest of the process. t3code's server has no handler for this; the message strings appear only in the client. For regent, a failed writer should end the Daemon. Either fail the Daemon's main scope when the writer's `exit` fires, or treat a `"Database writer exited"` SqlError as a defect. ensureDaemon will then start a fresh Daemon.
3. **A failed COMMIT is not rolled back.** Effect 4.1.6's `SqlClient.make` runs `onCommitFailure` after a failed COMMIT, "SQLite can keep a transaction open after COMMIT fails, for example on a deferred foreign key violation", and `makeSqliteAcquirers` supplies one that rolls back and poisons the connection if that fails (`effect/src/sql/SqlClient.ts:436-505`, `:776-783` in effect 4.1.6). t3code's `Client.make` call passes neither `onCommitFailure` nor `isTransaction` (`:1114-1126`). With `BEGIN IMMEDIATE` and no deferred foreign keys in regent's migrations, COMMIT can fail mainly on `SQLITE_FULL` or I/O errors. That is rare, but if it happens the writer stays inside the transaction and every later `BEGIN IMMEDIATE` fails. Add an `onCommitFailure` that sends `ROLLBACK` to the writer worker. This is a small, local change.
4. **The checkpoint worker is not needed at regent's load.** Its job is to keep checkpoints from delaying writes. The event loop is already safe because the writer is a worker. It adds a second writing connection, which is the WAL-reset pattern, and about 110 lines. With Node ≥ 24.15 it is safe to keep, and keeping it keeps the port verbatim. If regent ever has to support an older SQLite, turn it off rather than run it unpatched.
5. **The reader pool is more than regent needs.** Four readers exist so heavy reads do not queue behind writes. regent's reads are tiny. Turning it off (`readerWorker: false`) would also make the `readOnly` markers in `Engine.ts`, `Outbox.ts`, and `Daemon.ts` unnecessary, and reads would still run off the main thread on the writer worker. It is optional: the readers start lazily and are tested. One thing to watch if it stays on: a read on the reader sees a separate snapshot. It sees every commit that finished before it started, so the outbox's "next claimable" poll on the reader followed by a claim on the writer is safe only because the claim re-checks in its own transaction.
6. **It reaches into Effect internals.** The client builds its own `acquirer`/`borrower`/`transactionAcquirer`, sets `Scheduler.PreventSchedulerYield`, and reads `Tracer.ParentSpan` from the fiber context (`:983-1112`). Effect marks its SQL constructors `@stability unstable` (for example `makeSqliteAcquirers`). Expect to re-check the file on every Effect minor upgrade. t3code and regent both pin 4.1.6 today (`t3code:pnpm-workspace.yaml:47-50`; regent `package.json`).
7. **It has no Bun or t3code-runtime assumptions** that matter. It needs only `node:sqlite` and `node:worker_threads`. The only t3code naming left is the `@t3tools/shared/nodeSqliteClient/...` service keys (`:43-46`, `:99-106`).
8. **Tests on `:memory:` skip the worker.** Any regent engine test that uses an in-memory database tests the old main-thread path. Run at least the Daemon tests against a file in a temporary directory.
9. **Durability is a separate decision.** t3code uses `synchronous = NORMAL` (`Sqlite.ts:80-82`), and regent copied it. A power loss or OS crash can then roll back the last commits, including a turn boundary already acknowledged to a hook. Now that commits run in a worker, `synchronous = FULL` with `PRAGMA fullfsync = ON` costs about 4 ms per commit on this machine without touching the event loop. regent's load could afford that if acknowledged turn boundaries must survive a power cut. It is not needed to survive a Daemon crash, which `NORMAL` already covers.

## Recommendation

Keep the port on `daemon-skeleton`, with the code verbatim apart from these changes:

1. Set `engines.node` to `>=24.15` and change `checkNodeSqliteCompat` to match.
2. Make writer-worker death fatal to the Daemon.
3. Add `onCommitFailure` (a `ROLLBACK` on the writer) to the `Client.make` call.
4. Rename the `@t3tools` service keys.
5. Make sure the Daemon and engine tests open a file database, not `:memory:`.

Optional: run with `readerWorker: false` and drop the `readOnly` markers, and decide `synchronous` on purpose rather than by copying.

**What would change this decision:**

- **#62015 or a successor lands in a Node LTS** with a stable async `node:sqlite` API, and Effect ships a client for it. regent would then drop 1,150 lines of hand-built concurrency for a supported driver.
- **The writer worker proves flaky in regent's tests or in use,** for example lifecycle bugs like the five t3code fixed in its first week. The fallback is the plain `@effect/sql-sqlite-node` client with `wal_autocheckpoint = 0` and a checkpoint worker. That keeps the routine 4–11 ms checkpoint spikes off the loop and accepts that a stuck disk or an outside lock freezes the Daemon. At regent's load that is a defensible trade.
- **regent needs a Node 24 release older than 24.15.** Then turn off the checkpoint worker, because SQLite before 3.51.3 is unpatched.
