/**
 * The static migration manifest. Keys are `<id>_<name>`; ids only grow.
 * Times are epoch milliseconds.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const engineFoundation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Idempotency: one row per command id, accepted or rejected. A replay with the same
  // id and payload returns the stored result; a different payload is a conflict.
  yield* sql`
    CREATE TABLE command_receipts (
      command_id TEXT PRIMARY KEY,
      thread_id TEXT,
      command_type TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
      result_json TEXT,
      error_code TEXT,
      error_message TEXT,
      sequence INTEGER,
      accepted_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      command_id TEXT NOT NULL,
      thread_id TEXT,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      occurred_at INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX events_by_thread ON events (thread_id, sequence)`;
  yield* sql`CREATE INDEX events_by_command ON events (command_id, sequence)`;
  // Same shape as t3code's orchestration_v2_effect_outbox
  // (apps/server/src/persistence/Migrations/OrchestrationV2/Foundation.ts:102-120).
  yield* sql`
    CREATE TABLE effect_outbox (
      effect_id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      thread_id TEXT,
      effect_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL,
      claim_owner TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      last_error TEXT
    )
  `;
  yield* sql`CREATE INDEX effect_outbox_claimable ON effect_outbox (status, available_at)`;
  yield* sql`CREATE INDEX effect_outbox_by_thread ON effect_outbox (thread_id, status)`;
  // The Threads read model. Migration 2 rebuilds it with identity, project, and harness columns.
  yield* sql`
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    )
  `;
});

/**
 * Thread identity (ticket #3). Migration 1 created `threads` with no identity columns and
 * nothing wrote to it, so the table is rebuilt rather than altered: SQLite cannot add
 * NOT NULL columns without defaults.
 */
const threadIdentity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE threads`;
  yield* sql`
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      name TEXT NOT NULL,
      harness TEXT NOT NULL CHECK (harness IN ('claude', 'pi')),
      model TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      cwd TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    )
  `;
  // A Thread name is unique among the project's live Threads (amendment 14 of #1). Archiving
  // frees it.
  yield* sql`
    CREATE UNIQUE INDEX threads_live_name ON threads (project, name) WHERE archived_at IS NULL
  `;
});

/**
 * Headless Threads, Messages, and the lease (ticket #4). Read models only: every row is
 * written by a projector from an event.
 */
const headless = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A pi session file or a Claude session id. Null until the first headless start.
  yield* sql`ALTER TABLE threads ADD COLUMN session_ref TEXT`;
  yield* sql`
    CREATE TABLE superseded_sessions (
      thread_id TEXT NOT NULL,
      session_ref TEXT NOT NULL,
      superseded_at INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX superseded_sessions_by_thread ON superseded_sessions (thread_id)`;
  // One holder per Thread. Pid plus start time, so a reused pid never passes for the holder
  // (amendment 5 of #1).
  yield* sql`
    CREATE TABLE leases (
      thread_id TEXT PRIMARY KEY,
      holder_kind TEXT NOT NULL CHECK (holder_kind IN ('headless', 'birth', 'attached')),
      generation TEXT NOT NULL,
      pid INTEGER NOT NULL,
      process_start TEXT NOT NULL,
      acquired_at INTEGER NOT NULL
    )
  `;
  // A Message is in the inbox while `pending` or `delivering` (assigned to a delivery that has
  // not reached the harness yet). Inbox order is rowid order.
  yield* sql`
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      body TEXT NOT NULL,
      requested_mode TEXT NOT NULL,
      outcome TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'delivered', 'failed')),
      delivery_id TEXT,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      failure TEXT
    )
  `;
  yield* sql`CREATE INDEX messages_by_thread ON messages (thread_id, status)`;
  // One prompt carrying Messages delivered together. Unfinished while `scheduled` or `sent`.
  yield* sql`
    CREATE TABLE deliveries (
      delivery_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('scheduled', 'sent', 'done', 'failed', 'cancelled')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX deliveries_by_thread ON deliveries (thread_id, status)`;
  // The Turn ledger.
  yield* sql`
    CREATE TABLE turns (
      turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('regent', 'ben', 'harness')),
      delivery_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('open', 'completed', 'interrupted', 'failed')),
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      final_text TEXT
    )
  `;
  yield* sql`CREATE INDEX turns_by_thread ON turns (thread_id, started_at)`;
});

/**
 * Headless Claude Threads (ticket #5): the lease's per-launch token, Claude's turn origins and
 * hook keys in the Turn ledger, and subagents. SQLite cannot change a CHECK constraint, so
 * `turns` is rebuilt.
 */
const headlessClaude = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // How the Thread's session is born: 'tui' or 'headless'. Earlier Threads were never born in
  // a TUI.
  yield* sql`ALTER TABLE threads ADD COLUMN born TEXT NOT NULL DEFAULT 'headless'`;
  // A SHA-256 of the token the holder's launch got in its env. Adapters and hooks prove they
  // belong to the holder with it (amendment 4 of #1). Null for holders without one.
  yield* sql`ALTER TABLE leases ADD COLUMN token_hash TEXT`;
  yield* sql`
    CREATE TABLE turns_v2 (
      turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      origin TEXT NOT NULL
        CHECK (origin IN ('ben', 'regent', 'continuation', 'subagent', 'harness')),
      delivery_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('open', 'completed', 'interrupted', 'failed')),
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      final_text TEXT,
      -- Claude's prompt_id, from the hooks. Null for pi turns.
      prompt_id TEXT,
      -- Whether the Headless Claude result has cross-checked this turn.
      result_checked INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    INSERT INTO turns_v2 (turn_id, thread_id, origin, delivery_id, status, started_at, ended_at, final_text)
    SELECT turn_id, thread_id, origin, delivery_id, status, started_at, ended_at, final_text FROM turns
  `;
  yield* sql`DROP TABLE turns`;
  yield* sql`ALTER TABLE turns_v2 RENAME TO turns`;
  yield* sql`CREATE INDEX turns_by_thread ON turns (thread_id, started_at)`;
  // Claude subagents seen through SubagentStart, so a SubagentStop with no start is ignored.
  yield* sql`
    CREATE TABLE subagents (
      thread_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_type TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      PRIMARY KEY (thread_id, agent_id)
    )
  `;
});

const deliveryModes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A delivery's prompt goes after the running turn (`prompt`) or into it (`steer`, #8).
  yield* sql`
    ALTER TABLE deliveries ADD COLUMN kind TEXT NOT NULL DEFAULT 'prompt'
      CHECK (kind IN ('prompt', 'steer'))
  `;
});

/**
 * Attention items and Messages to `ben` (ticket #6). Read models only: every row is written by a
 * projector from an event.
 */
const attention = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Open while resolved_at is null. At most one open item per cause key.
  yield* sql`
    CREATE TABLE attention_items (
      item_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      thread_id TEXT,
      cause_key TEXT NOT NULL,
      summary TEXT NOT NULL,
      hint TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolution TEXT
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX attention_items_open_cause ON attention_items (cause_key)
    WHERE resolved_at IS NULL
  `;
  yield* sql`CREATE INDEX attention_items_by_thread ON attention_items (thread_id, resolved_at)`;
  // The user's inbox: Messages Threads sent to `ben`. Unread while read_at is null.
  yield* sql`
    CREATE TABLE ben_messages (
      message_id TEXT PRIMARY KEY,
      sender_thread_id TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      read_at INTEGER
    )
  `;
});

/**
 * The Wake budget (ticket #7). A Message the spent budget holds waits in the inbox as `held`;
 * `budget_spent` marks a Message that has paid for its wake, so a Message put back in the inbox
 * never pays twice. SQLite cannot change a CHECK constraint, so `messages` is rebuilt.
 */
const wakeBudget = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE messages_v2 (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      body TEXT NOT NULL,
      requested_mode TEXT NOT NULL,
      outcome TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'held', 'delivering', 'delivered', 'failed')),
      delivery_id TEXT,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      failure TEXT,
      budget_spent INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    INSERT INTO messages_v2 (
      rowid, message_id, thread_id, sender, body, requested_mode, outcome, status, delivery_id,
      created_at, delivered_at, failure
    )
    SELECT rowid, message_id, thread_id, sender, body, requested_mode, outcome, status, delivery_id,
      created_at, delivered_at, failure
    FROM messages
  `;
  yield* sql`DROP TABLE messages`;
  yield* sql`ALTER TABLE messages_v2 RENAME TO messages`;
  yield* sql`CREATE INDEX messages_by_thread ON messages (thread_id, status)`;
  // Wakes spent since the user last spoke to the Thread. No row means none.
  yield* sql`
    CREATE TABLE wake_budgets (
      thread_id TEXT PRIMARY KEY,
      spent INTEGER NOT NULL
    )
  `;
});

/**
 * Session changes and lost sessions (ticket #14).
 * - `turns.session_ref`: the harness session a turn ran in, so a start knows whether the
 *   Thread's session has turns and must be resumed, never started anew. Older turns are taken
 *   to belong to the Thread's current session.
 * - `threads.session_ending` and `session_ending_generation`: the Thread's Claude session ended
 *   for `/clear` under that lease generation, so the `SessionStart` that follows is its new one.
 * - `threads.session_held`: a session that could not be resumed but may still be live, so the
 *   Thread waits for the user. `session_released`: the one the user told regent to replace.
 * - `threads.session_seed`: the summary a replacement session's first prompt opens with. Since
 *   #52 it also holds the context reminder a Codex Thread's next prompt opens with after its
 *   driver reports a compaction.
 */
const sessionChanges = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE turns ADD COLUMN session_ref TEXT`;
  yield* sql`
    UPDATE turns SET session_ref = (
      SELECT session_ref FROM threads WHERE threads.thread_id = turns.thread_id
    )
  `;
  yield* sql`CREATE INDEX turns_by_session ON turns (thread_id, session_ref)`;
  yield* sql`ALTER TABLE threads ADD COLUMN session_ending TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN session_ending_generation TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN session_held TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN session_released TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN session_seed TEXT`;
});

/**
 * Approvals (ticket #12). A read model only: every row is written by a projector from an event.
 * One row per tool call Claude asked about, keyed for the user by a short id.
 */
const approvals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE approvals (
      approval_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      -- The Headless process that asked, and its id for the call.
      generation TEXT NOT NULL,
      request_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      input_json TEXT NOT NULL,
      suggestions_json TEXT NOT NULL,
      title TEXT,
      reason TEXT,
      blocked_path TEXT,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'superseded', 'cancelled')),
      -- For an approved one: 'once', or 'session' to allow it for the rest of the session.
      scope TEXT,
      deny_reason TEXT,
      requested_at INTEGER NOT NULL,
      answered_at INTEGER,
      -- When the answer reached the process that asked.
      delivered_at INTEGER,
      -- Why it expired, was superseded, or was cancelled.
      settled_reason TEXT,
      -- When the user spoke to the Thread after it expired, which lets Continuation run again.
      acknowledged_at INTEGER
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX approvals_by_request ON approvals (thread_id, generation, request_id)
  `;
  yield* sql`CREATE INDEX approvals_by_thread ON approvals (thread_id, status)`;
});

/**
 * Attach and detach (ticket #9). Read models only: every row is written by a projector from an
 * event.
 */
const attach = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One row per Thread while it is being attached or is attached. Detach deletes it.
  yield* sql`
    CREATE TABLE attachments (
      thread_id TEXT PRIMARY KEY,
      attach_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('handoff', 'opening', 'running')),
      cut_turn_id TEXT,
      continued INTEGER NOT NULL DEFAULT 0,
      block TEXT,
      -- The live Adapter's connection, while one is registered.
      adapter TEXT,
      created_at INTEGER NOT NULL
    )
  `;
  // Threads whose inbox waits until the user next speaks to them, because they stopped a turn.
  yield* sql`
    CREATE TABLE inbox_holds (
      thread_id TEXT PRIMARY KEY,
      held_at INTEGER NOT NULL
    )
  `;
});

/**
 * The harness registry (ADR-0010): the `harness` column loses its CHECK, so a new harness needs
 * no migration. The daemon checks names against its registry instead. SQLite cannot drop a
 * CHECK, so `threads` is rebuilt with the same columns, in the same order, and its index.
 */
const harnessRegistry = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE threads_v2 (
      thread_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      name TEXT NOT NULL,
      harness TEXT NOT NULL,
      model TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      cwd TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      archived_at INTEGER,
      session_ref TEXT,
      born TEXT NOT NULL DEFAULT 'headless',
      session_ending TEXT,
      session_ending_generation TEXT,
      session_held TEXT,
      session_released TEXT,
      session_seed TEXT
    )
  `;
  yield* sql`
    INSERT INTO threads_v2 (
      thread_id, project, name, harness, model, permission_mode, cwd, created_at, archived_at,
      session_ref, born, session_ending, session_ending_generation, session_held,
      session_released, session_seed
    )
    SELECT thread_id, project, name, harness, model, permission_mode, cwd, created_at, archived_at,
      session_ref, born, session_ending, session_ending_generation, session_held,
      session_released, session_seed
    FROM threads
  `;
  yield* sql`DROP TABLE threads`;
  yield* sql`ALTER TABLE threads_v2 RENAME TO threads`;
  yield* sql`
    CREATE UNIQUE INDEX threads_live_name ON threads (project, name) WHERE archived_at IS NULL
  `;
});

/**
 * Crash recovery and restart (#13): when regent last let go of each Thread's session, for the
 * transcript-tip check; the turns a planned stop cut, for the next start to continue; the
 * automatic continuations each Thread had, for the crash-loop cap; and why an inbox is held.
 */
const crashRecovery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // When regent's lease on the Thread's current session was last released. A transcript entry
  // newer than this was written by something regent did not run.
  yield* sql`ALTER TABLE threads ADD COLUMN session_left_at INTEGER`;
  // A Thread `regent daemon stop` cut off mid-turn (`turn_id`) or with a delivery on its way
  // (null), which the next start resumes.
  yield* sql`
    CREATE TABLE planned_resumes (
      thread_id TEXT PRIMARY KEY,
      turn_id TEXT,
      created_at INTEGER NOT NULL
    )
  `;
  // Automatic continuations after a process was lost, for the cap of 3 in 5 minutes.
  yield* sql`
    CREATE TABLE automatic_continuations (
      thread_id TEXT NOT NULL,
      cause TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX automatic_continuations_by_thread
    ON automatic_continuations (thread_id, created_at)
  `;
  yield* sql`
    ALTER TABLE inbox_holds ADD COLUMN reason TEXT NOT NULL DEFAULT 'ben-stopped'
      CHECK (reason IN ('ben-stopped', 'crash-loop'))
  `;
});

/**
 * Roles (#47): the role a Thread was created from, its layout for attach, its `[launch]` table
 * (JSON), and its standing instructions, which the first delivered prompt opens with until a
 * Message has been delivered.
 */
const roles = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN role TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN layout TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN launch TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN role_instructions TEXT`;
});

/**
 * Delegate and Requests (#48): a Thread's parent, creator, and workspace; the Requests record;
 * which Request a Message carries and in what part (the Request itself, or its ending); and
 * whether a Claude turn ended with background work pending, which holds its implicit Reply.
 */
const requests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The supervising Thread, or null. Fixed at creation in step 4.
  yield* sql`ALTER TABLE threads ADD COLUMN parent TEXT`;
  // The creating Thread's id, or 'ben'. Null on Threads from before delegate.
  yield* sql`ALTER TABLE threads ADD COLUMN creator TEXT`;
  // How the workspace (the Thread's cwd) was made: 'shared' only, until isolated workspaces.
  yield* sql`ALTER TABLE threads ADD COLUMN workspace_provider TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN workspace_branch TEXT`;
  yield* sql`CREATE INDEX threads_by_parent ON threads (parent)`;
  yield* sql`
    CREATE TABLE requests (
      request_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('delegate', 'question')),
      -- A Thread id, or 'ben'.
      requester TEXT NOT NULL,
      responder TEXT NOT NULL,
      task TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'replied', 'failed', 'cancelled')),
      -- The Reply, or the failure or cancellation reason.
      outcome TEXT,
      -- Who ended it: a Thread id, 'ben', or 'regent'.
      ended_by TEXT,
      -- The turn whose final message was the Reply.
      reply_turn_id TEXT,
      created_at INTEGER NOT NULL,
      ended_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX requests_by_responder ON requests (responder, state)`;
  yield* sql`CREATE INDEX requests_by_requester ON requests (requester, state)`;
  // The Request a Message carries: 'request' (to the responder) or 'ending' (to the requester).
  yield* sql`ALTER TABLE messages ADD COLUMN request_id TEXT`;
  yield* sql`ALTER TABLE messages ADD COLUMN request_part TEXT`;
  // A Claude Stop hook listed background work that holds a Reply (#44, "Requests").
  yield* sql`ALTER TABLE turns ADD COLUMN background_pending INTEGER NOT NULL DEFAULT 0`;
});

/**
 * Cancel and stop (#50): a stop holds the Thread's inbox for a new reason, `stopped`, and leaves
 * a note for whatever next wakes it. SQLite cannot change a CHECK, so `inbox_holds` is rebuilt.
 */
const cancelStop = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE inbox_holds_next (
      thread_id TEXT PRIMARY KEY,
      held_at INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT 'ben-stopped'
        CHECK (reason IN ('ben-stopped', 'crash-loop', 'stopped'))
    )
  `;
  yield* sql`
    INSERT INTO inbox_holds_next (thread_id, held_at, reason)
    SELECT thread_id, held_at, reason FROM inbox_holds
  `;
  yield* sql`DROP TABLE inbox_holds`;
  yield* sql`ALTER TABLE inbox_holds_next RENAME TO inbox_holds`;
  // What the Thread is told with its next delivered prompt: who stopped it, and which of its
  // Requests were cancelled. Cleared by the turn that delivery starts.
  yield* sql`ALTER TABLE threads ADD COLUMN pending_note TEXT`;
});

/**
 * Isolated workspaces (#53): where a workspace is in its lifecycle, each repo's checkout in it
 * (JSON), and why it failed or was kept. Null state on Threads from before: their workspaces are
 * shared, and ready.
 */
const workspaces = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE threads ADD COLUMN workspace_state TEXT
      CHECK (workspace_state IN ('creating', 'ready', 'failed', 'removing', 'removed', 'kept'))
  `;
  yield* sql`ALTER TABLE threads ADD COLUMN workspace_checkouts TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN workspace_reason TEXT`;
});

/**
 * Attach for Codex (#60, ADR-0012): a TUI that joins the running headless process instead of
 * taking its session over. Its attach holds no lease, so the row itself keeps the app-server's
 * endpoint and the wrapper's TUI pid and token.
 */
const sharedAttach = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN shared INTEGER NOT NULL DEFAULT 0`;
  // The endpoint the TUI joins (`unix://…`), once the headless process serves it.
  yield* sql`ALTER TABLE attachments ADD COLUMN endpoint TEXT`;
  // The wrapper's token hash, then the TUI's pid and start time, as the lease holds them.
  yield* sql`ALTER TABLE attachments ADD COLUMN token_hash TEXT`;
  yield* sql`ALTER TABLE attachments ADD COLUMN pid INTEGER`;
  yield* sql`ALTER TABLE attachments ADD COLUMN process_start TEXT`;
});

/**
 * Batches (#146): the Requests one sender sends in one call, sharing one wake policy. A batch is
 * fixed when it is sent; its endings are recorded on its Requests.
 */
const batches = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE batches (
      batch_id TEXT PRIMARY KEY,
      -- A Thread id, or 'ben'.
      requester TEXT NOT NULL,
      wake_policy TEXT NOT NULL CHECK (wake_policy IN ('each', 'all')),
      created_at INTEGER NOT NULL
    )
  `;
  yield* sql`ALTER TABLE requests ADD COLUMN batch_id TEXT REFERENCES batches (batch_id)`;
  yield* sql`CREATE INDEX requests_by_batch ON requests (batch_id)`;
});

/**
 * The `all` wake policy (#147): an ending its requester is never told of (its own cancel, or a
 * requester stopped in the same cascade) still completes an `all` batch, so it is recorded.
 */
const quietEndings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE requests ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0`;
});

/**
 * Layouts as commands (#157): who asked for each attach, where from, whether its layout takes
 * focus, and whether `regent attach --here` runs its TUI. A role's layout becomes a JSON argv.
 */
const attachOrigin = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN requested_by TEXT NOT NULL DEFAULT 'ben'`;
  yield* sql`ALTER TABLE attachments ADD COLUMN origin TEXT`;
  yield* sql`ALTER TABLE attachments ADD COLUMN focus INTEGER NOT NULL DEFAULT 1`;
  yield* sql`ALTER TABLE attachments ADD COLUMN here INTEGER NOT NULL DEFAULT 0`;
  yield* sql`UPDATE threads SET layout = json_array(layout) WHERE layout IS NOT NULL`;
});

/**
 * `regent detach` and the mode hooks (#177): the hook that asked for each attach, and who asked
 * to close its TUI, with their causation depths (ADR-0015), as JSON principals.
 */
const detachRequests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN hook TEXT`;
  yield* sql`ALTER TABLE attachments ADD COLUMN closing_by TEXT`;
  yield* sql`ALTER TABLE attachments ADD COLUMN closing_hook TEXT`;
});

/**
 * Every Thread is born headless (#208): the hidden TUI that ran a Claude Thread's first turn is
 * retired, and `born` with it. A `birth` lease that a crashed daemon left becomes a headless
 * one, which recovery stops and releases like any other. If that birth's first turn never
 * started, the Thread is unborn again, as recovery used to make it, so its next Message births
 * a new session instead of resuming one that may not exist.
 */
const retireBorn = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE threads SET session_ref = NULL, session_left_at = NULL
    WHERE thread_id IN (SELECT thread_id FROM leases WHERE holder_kind = 'birth')
      AND NOT EXISTS (SELECT 1 FROM turns WHERE turns.thread_id = threads.thread_id)
  `;
  yield* sql`UPDATE leases SET holder_kind = 'headless' WHERE holder_kind = 'birth'`;
  yield* sql`ALTER TABLE threads DROP COLUMN born`;
});

/**
 * The harness's own model (#245): a Thread that nothing names a model for has none until its
 * harness reports the one it ran, so `model` loses its NOT NULL. SQLite cannot drop one, so
 * `threads` is rebuilt with the same columns, in the same order, and its indexes.
 */
const harnessModel = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE threads_next (
      thread_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      name TEXT NOT NULL,
      harness TEXT NOT NULL,
      model TEXT,
      permission_mode TEXT NOT NULL,
      cwd TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      archived_at INTEGER,
      session_ref TEXT,
      session_ending TEXT,
      session_ending_generation TEXT,
      session_held TEXT,
      session_released TEXT,
      session_seed TEXT,
      session_left_at INTEGER,
      role TEXT,
      layout TEXT,
      launch TEXT,
      role_instructions TEXT,
      parent TEXT,
      creator TEXT,
      workspace_provider TEXT,
      workspace_branch TEXT,
      pending_note TEXT,
      workspace_state TEXT
        CHECK (workspace_state IN ('creating', 'ready', 'failed', 'removing', 'removed', 'kept')),
      workspace_checkouts TEXT,
      workspace_reason TEXT
    )
  `;
  yield* sql`
    INSERT INTO threads_next (
      thread_id, project, name, harness, model, permission_mode, cwd, created_at, archived_at,
      session_ref, session_ending, session_ending_generation, session_held, session_released,
      session_seed, session_left_at, role, layout, launch, role_instructions, parent, creator,
      workspace_provider, workspace_branch, pending_note, workspace_state, workspace_checkouts,
      workspace_reason
    )
    SELECT
      thread_id, project, name, harness, model, permission_mode, cwd, created_at, archived_at,
      session_ref, session_ending, session_ending_generation, session_held, session_released,
      session_seed, session_left_at, role, layout, launch, role_instructions, parent, creator,
      workspace_provider, workspace_branch, pending_note, workspace_state, workspace_checkouts,
      workspace_reason
    FROM threads
  `;
  yield* sql`DROP TABLE threads`;
  yield* sql`ALTER TABLE threads_next RENAME TO threads`;
  yield* sql`
    CREATE UNIQUE INDEX threads_live_name ON threads (project, name) WHERE archived_at IS NULL
  `;
  yield* sql`CREATE INDEX threads_by_parent ON threads (parent)`;
});

/**
 * An attach asked while its Thread's headless start is pending waits for the session that start
 * makes, holding the Thread headless until then (#363).
 */
const attachAwaitsSession = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN awaiting_session INTEGER NOT NULL DEFAULT 0`;
});

/**
 * A failed turn keeps why it failed (#420): its class, the reset time its harness gave, and the
 * harness's own label. Turns that failed before this have no class, so they are `unknown`.
 */
const turnFailures = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE turns ADD COLUMN failure_class TEXT`;
  yield* sql`ALTER TABLE turns ADD COLUMN failure_resets_at INTEGER`;
  yield* sql`ALTER TABLE turns ADD COLUMN failure_label TEXT`;
  yield* sql`UPDATE turns SET failure_class = 'unknown' WHERE status = 'failed'`;
});

/**
 * A delayed Message (#388) waits in the inbox until `not_before`, which its release clears.
 */
const sendAfter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE messages ADD COLUMN not_before INTEGER`;
});

/**
 * Paused accounts (#418, #421): an account whose usage limit was hit, until it resets. The row
 * outlives the pause (`lifted_at`), so the fallback streak carries across pauses. `reported`: the
 * harness gave the reset time; 0 for a fallback period. `paused_by`: the Thread whose failure
 * paused it.
 */
const pausedAccounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE paused_accounts (
      account TEXT PRIMARY KEY,
      harness TEXT NOT NULL,
      paused_at INTEGER NOT NULL,
      paused_until INTEGER NOT NULL,
      reported INTEGER NOT NULL,
      fallback_streak INTEGER NOT NULL DEFAULT 0,
      paused_by TEXT NOT NULL,
      lifted_at INTEGER
    )
  `;
});

/**
 * A delivery records its send (#412, ADR-0017): the exact text, the lease generation it went to,
 * and when. `sent` now means sent, not accepted, so acceptance gets its own time; a delivery that
 * was `sent` before this was accepted.
 */
const deliverySend = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE deliveries ADD COLUMN sent_text TEXT`;
  yield* sql`ALTER TABLE deliveries ADD COLUMN sent_generation TEXT`;
  yield* sql`ALTER TABLE deliveries ADD COLUMN sent_at INTEGER`;
  yield* sql`ALTER TABLE deliveries ADD COLUMN accepted_at INTEGER`;
  yield* sql`UPDATE deliveries SET accepted_at = updated_at WHERE status = 'sent'`;
});

/**
 * A Message settling could not account for goes again marked as a possible repeat (#413,
 * ADR-0017), and every later prompt that carries it says so.
 */
const possibleRepeat = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE messages ADD COLUMN possible_repeat INTEGER NOT NULL DEFAULT 0`;
});

/** The keys whose JSON value, or anything inside it, names a party: `ben` there was the user. */
const PARTY_KEYS = new Set([
  "abortedBy",
  "by",
  "closingBy",
  "creator",
  "detachedBy",
  "endedBy",
  "origin",
  "overridesBy",
  "requestedBy",
  "requester",
  "responder",
  "sender",
  "senderName",
  "speaker",
  "threadId",
  "to",
  "typedBy",
  "who",
]);
/** The keys whose JSON value, or anything inside it, is the id of a Message to the user. */
const MESSAGE_ID_KEYS = new Set(["causeKey", "messageId", "messageIds"]);
/** Values that named the user and mean nothing else, wherever they are. */
const RENAMED_VALUES: Readonly<Record<string, string>> = {
  "ben-spoke": "human-spoke",
  "ben-stopped": "human-stopped",
  "message-to-ben": "message-to-human",
};
const OLD_MESSAGE_ID = /^ben:\S+$/;
const OLD_CAUSE_KEY = "message-to-ben:";

type Context = "party" | "message-id" | undefined;

const renameMessageId = (id: string) => (OLD_MESSAGE_ID.test(id) ? `human:${id.slice(4)}` : id);

const renamedValue = (value: string, context: Context): string => {
  const fixed = RENAMED_VALUES[value];
  if (fixed !== undefined) return fixed;
  if (context === "party" && value === "ben") return "human";
  if (context !== "message-id") return value;
  return value.startsWith(OLD_CAUSE_KEY)
    ? `message-to-human:${renameMessageId(value.slice(OLD_CAUSE_KEY.length))}`
    : renameMessageId(value);
};

const renamedJson = (value: unknown, context: Context): unknown => {
  if (typeof value === "string") return renamedValue(value, context);
  if (Array.isArray(value)) return value.map((item) => renamedJson(item, context));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      renamedJson(
        item,
        context ??
          (PARTY_KEYS.has(key) ? "party" : MESSAGE_ID_KEYS.has(key) ? "message-id" : undefined),
      ),
    ]),
  );
};

/**
 * Rebuilds `table` from its own schema text with every `'ben'` and `'ben-stopped'` in it renamed,
 * since SQLite cannot change a CHECK or a DEFAULT, copying each row with `columns` renamed the
 * same way, and makes its indexes again.
 */
const rebuildWithoutBen = Effect.fnUntraced(function* (
  table: string,
  columns: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const [schema] = yield* sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ${table}
  `;
  const indexes = yield* sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ${table} AND sql IS NOT NULL
  `;
  const names = (yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info(${table}) ORDER BY cid
  `).map((column) => column.name);
  const next = `${table}_next`;
  const created = schema!.sql
    .replace(/^CREATE TABLE\s+("?)\w+\1/, `CREATE TABLE ${next}`)
    .replaceAll("'ben-stopped'", "'human-stopped'")
    .replaceAll("'ben'", "'human'");
  yield* sql.unsafe(created);
  const selected = names.map((name) =>
    columns.includes(name)
      ? // oxlint-disable-next-line regent/no-ben-in-copy -- SQL, not copy.
        `CASE ${name} WHEN 'ben' THEN 'human' WHEN 'ben-stopped' THEN 'human-stopped' ELSE ${name} END`
      : name,
  );
  yield* sql.unsafe(
    `INSERT INTO ${next} (${names.join(", ")}) SELECT ${selected.join(", ")} FROM ${table}`,
  );
  yield* sql.unsafe(`DROP TABLE ${table}`);
  yield* sql.unsafe(`ALTER TABLE ${next} RENAME TO ${table}`);
  for (const index of indexes) yield* sql.unsafe(index.sql);
});

const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(Json);
const encodeJson = Schema.encodeEffect(Json);

/** Rewrites a JSON column's rows that may name the user. A row that is not JSON stays as it is. */
const renameInJson = Effect.fnUntraced(function* (table: string, key: string, column: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<Record<string, string>>(
    // oxlint-disable-next-line regent/no-ben-in-copy -- SQL, not copy.
    `SELECT ${key} AS row_key, ${column} AS json FROM ${table} WHERE ${column} LIKE '%ben%'`,
  );
  for (const row of rows) {
    const json = row["json"]!;
    const decoded = yield* decodeJson(json).pipe(Effect.option);
    if (decoded._tag === "None") continue;
    const renamed = yield* encodeJson(renamedJson(decoded.value, undefined));
    if (renamed === json) continue;
    yield* sql.unsafe(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`, [
      renamed,
      row["row_key"]!,
    ]);
  }
});

/**
 * The user is `human`, no longer `ben` (#477): in every stored party, the CHECKs and DEFAULTs
 * that name it, the stop that holds an inbox (`human-stopped`), the attention kind
 * (`message-to-human`), the inbox's table and its Message ids (`human:<id>`), the operation and
 * event names, and the JSON of events, effects, and command results.
 */
const humanIdentity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* rebuildWithoutBen("turns", ["origin"]);
  yield* rebuildWithoutBen("inbox_holds", ["reason"]);
  yield* rebuildWithoutBen("attachments", ["requested_by", "closing_by"]);
  yield* sql`UPDATE messages SET sender = 'human' WHERE sender = 'ben'`;
  yield* sql`UPDATE threads SET creator = 'human' WHERE creator = 'ben'`;
  yield* sql`UPDATE requests SET requester = 'human' WHERE requester = 'ben'`;
  yield* sql`UPDATE requests SET responder = 'human' WHERE responder = 'ben'`;
  yield* sql`UPDATE requests SET ended_by = 'human' WHERE ended_by = 'ben'`;
  yield* sql`UPDATE batches SET requester = 'human' WHERE requester = 'ben'`;
  yield* sql`ALTER TABLE ben_messages RENAME TO human_messages`;
  yield* sql`
    UPDATE human_messages SET message_id = 'human:' || substr(message_id, 5)
    WHERE message_id LIKE 'ben:%'
  `;
  yield* sql`
    UPDATE attention_items SET kind = 'message-to-human' WHERE kind = 'message-to-ben'
  `;
  yield* sql`
    UPDATE attention_items SET cause_key = 'message-to-human:' || CASE
      WHEN substr(cause_key, 16, 4) = 'ben:' THEN 'human:' || substr(cause_key, 20)
      ELSE substr(cause_key, 16)
    END
    WHERE cause_key LIKE 'message-to-ben:%'
  `;
  yield* sql`UPDATE command_receipts SET thread_id = 'human' WHERE thread_id = 'ben'`;
  yield* sql`UPDATE events SET thread_id = 'human' WHERE thread_id = 'ben'`;
  yield* sql`UPDATE effect_outbox SET thread_id = 'human' WHERE thread_id = 'ben'`;
  yield* sql`
    UPDATE command_receipts SET command_type = 'human' || substr(command_type, 4)
    WHERE command_type IN ('ben.receive', 'ben.inbox.read')
  `;
  yield* sql`
    UPDATE events SET event_type = 'human' || substr(event_type, 4)
    WHERE event_type IN ('ben.message-received', 'ben.messages-read')
  `;
  yield* renameInJson("command_receipts", "command_id", "result_json");
  yield* renameInJson("events", "sequence", "payload_json");
  yield* renameInJson("effect_outbox", "effect_id", "payload_json");
});

/**
 * Settled Threads (#511): when a live Thread was settled, or null while it was in play. Migration 55
 * drops it.
 */
const settled = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN settled_at INTEGER`;
});

/**
 * An attach's layout runs while the headless process is still being stopped (#501): a layout that
 * fails then is kept, for the handoff's end to fail the attach with it.
 */
const attachmentsLayoutFailed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN layout_failed TEXT`;
});

/**
 * An attach's layout that placed its pane (#534), for `regent attach` to wait on: the layout's
 * outcome, not its wrapper's claim, which waits for the handoff.
 */
const attachmentsLayoutOpened = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN layout_opened INTEGER NOT NULL DEFAULT 0`;
});

/**
 * The root the daemon launched an attach's TUI from (#590): the TUI loads its adapter from there
 * until it exits, even after the daemon restarts onto another build, so `regent upgrade` keeps it.
 */
const attachmentsRoot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN root TEXT`;
});

/**
 * Waits (#710): a command regent runs for a Thread until it exits. `pid` is the one its start
 * captured, null until recorded; `ending` and `exit_code` say how it ended, once it has.
 */
const waits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE waits (
      wait_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      command_json TEXT NOT NULL,
      cwd TEXT NOT NULL,
      dir TEXT NOT NULL,
      log_path TEXT NOT NULL,
      status_path TEXT NOT NULL,
      pid INTEGER,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      ending TEXT CHECK (ending IN ('exited', 'timed-out', 'cancelled', 'lost')),
      exit_code INTEGER
    )
  `;
  yield* sql`CREATE INDEX waits_pending ON waits (thread_id) WHERE ended_at IS NULL`;
});

/**
 * A wait's timeout (#718), for `regent show` and the TUI to display; its timer still ends it.
 * Null for a wait whose timer is gone.
 */
const waitTimeouts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE waits ADD COLUMN timeout_ms INTEGER`;
  // A pending wait's timer holds its timeout.
  yield* sql`
    UPDATE waits SET timeout_ms = (
      SELECT json_extract(payload_json, '$.timeoutMs') FROM effect_outbox
      WHERE effect_id = 'wait-timeout:' || waits.wait_id
    )
  `;
});

/**
 * A wait's kill intent (#731): how Regent is ending it, recorded before it signals the command, so
 * a daemon that stops mid-kill finishes the kill and ends the wait as the kill meant to.
 */
const waitKillIntent = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE waits ADD COLUMN kill_ending TEXT`;
});

/**
 * Whether Regent made a Thread's workspace branch (#750): `regent new --branch` checks out one
 * that exists, which `workspace rm` and archive never delete. Every branch before made by Regent.
 */
const workspaceBranchCreated = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN workspace_branch_created INTEGER NOT NULL DEFAULT 1`;
});

/**
 * Drops `workspace_branch_created` (#752): removing a workspace deletes a branch where it is merged,
 * whoever made it, so who made it no longer matters.
 */
const dropWorkspaceBranchCreated = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads DROP COLUMN workspace_branch_created`;
});

/**
 * Who receives a Request's ending (#771), as a JSON array of Thread ids and `human`: before, its
 * requester alone.
 */
const requestRecipients = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE requests ADD COLUMN recipients TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`UPDATE requests SET recipients = json_array(requester)`;
});

/**
 * Whether Regent made a Thread's workspace branch (#780): `regent rename` renames only such a branch,
 * never one `--branch` checked out. Unknown for a Thread from before, so its branch keeps its name.
 */
const workspaceBranchMade = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN workspace_branch_made INTEGER NOT NULL DEFAULT 0`;
});

/** The named layout an attach asked for (`regent attach --layout`, #782). */
const attachmentsLayout = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN layout TEXT`;
});

/**
 * A focused attach whose pane a layout command opens (#783): once its TUI starts, regent has each
 * connected Rex app show its block, which the command's own `--focus` does not.
 */
const attachmentsShowInApps = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attachments ADD COLUMN show_in_apps INTEGER NOT NULL DEFAULT 0`;
});

/**
 * Pull requests on isolated workspaces (#792): each workspace owner's verified association with a
 * pull request, and its last successful state, so a badge outlives a restart or an offline read.
 */
const pullRequests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pull_requests (
      thread_id TEXT NOT NULL,
      host TEXT NOT NULL,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'draft', 'merged', 'closed')),
      url TEXT NOT NULL,
      PRIMARY KEY (thread_id, host, repo, number)
    )
  `;
});

/**
 * When a closed pull request was closed (#798): the cadence watches it for a day, then stops. One
 * already closed gets its day from now, as its close time was never kept.
 */
const pullRequestsClosedAt = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE pull_requests ADD COLUMN closed_at TEXT`;
  yield* sql`
    UPDATE pull_requests SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE state = 'closed'
  `;
});

/**
 * A pull request per checkout of an isolated workspace (#807), as t3code keeps one per branch: its
 * last snapshot, and the head it was read against. The old rows, one per open pull request a
 * repository's list showed, have no checkout; the start's lookups find them again, merged and
 * closed ones too.
 */
const pullRequestsPerCheckout = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE pull_requests`;
  yield* sql`
    CREATE TABLE pull_requests (
      thread_id TEXT NOT NULL,
      checkout TEXT NOT NULL,
      host TEXT NOT NULL,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'draft', 'merged', 'closed')),
      updated_at TEXT,
      closed_at TEXT,
      merged_at TEXT,
      upstream_ref TEXT,
      head_branch TEXT NOT NULL,
      remote_name TEXT,
      head_remote_url_key TEXT,
      PRIMARY KEY (thread_id, checkout)
    )
  `;
});

/**
 * A Thread's link to one pull request by URL (#948), apart from its workspace's branch, and the
 * linked pull request's last successful read: null until the first.
 */
const pullRequestLinks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pull_request_links (
      thread_id TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      url TEXT NOT NULL,
      title TEXT,
      state TEXT CHECK (state IN ('open', 'draft', 'merged', 'closed')),
      updated_at TEXT,
      closed_at TEXT,
      merged_at TEXT
    )
  `;
});

/**
 * A Thread's effort (#808): its own field beside the model. A Codex Thread's model carried it after
 * the last `@` (`gpt-6-luna@low`), which is split off. A leading or trailing `@` named no effort
 * under that rule, so such a model stays as it is.
 */
const threadEffort = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN effort TEXT`;
  const suffixed = yield* sql<{ readonly thread_id: string; readonly model: string }>`
    SELECT thread_id, model FROM threads WHERE harness = 'codex' AND instr(model, '@') > 0
  `;
  for (const { thread_id, model } of suffixed) {
    const at = model.lastIndexOf("@");
    if (at <= 0 || at === model.length - 1) continue;
    yield* sql`
      UPDATE threads SET model = ${model.slice(0, at)}, effort = ${model.slice(at + 1)}
      WHERE thread_id = ${thread_id}
    `;
  }
});

/**
 * One command creates Threads (#830): a Request a create opens has kind `create`, no longer
 * `delegate`. SQLite cannot change a CHECK, so `requests` is rebuilt from its own schema text,
 * each row copied with its kind renamed, and its indexes made again.
 */
const requestKindCreate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [schema] = yield* sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'requests'
  `;
  const indexes = yield* sql<{ readonly sql: string }>`
    SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'requests' AND sql IS NOT NULL
  `;
  const names = (yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('requests') ORDER BY cid
  `).map((column) => column.name);
  yield* sql.unsafe(
    schema!.sql
      .replace(/^CREATE TABLE\s+("?)\w+\1/, "CREATE TABLE requests_next")
      .replace("'delegate'", "'create'"),
  );
  const selected = names.map((name) =>
    name === "kind" ? "CASE kind WHEN 'delegate' THEN 'create' ELSE kind END" : name,
  );
  yield* sql.unsafe(
    `INSERT INTO requests_next (${names.join(", ")}) SELECT ${selected.join(", ")} FROM requests`,
  );
  yield* sql`DROP TABLE requests`;
  yield* sql`ALTER TABLE requests_next RENAME TO requests`;
  for (const index of indexes) yield* sql.unsafe(index.sql);
});

/**
 * Whether a created Thread's Request waits for the attach its creator asks for next (#833), so a
 * workspace ready before that attach does not send it headless. None from before does.
 */
const requestAwaitsAttach = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE requests ADD COLUMN awaits_attach INTEGER NOT NULL DEFAULT 0`;
});

/** A Request's one-line summary (#854), which its creator or a hook may set. */
const requestSummary = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE requests ADD COLUMN summary TEXT`;
});

/**
 * Changing a Thread's harness (#851): the swap it waits for, what its last one left, once it has
 * changed harness, the one its role's `[launch] args` are for, and whether its `session_seed` goes
 * out with a context reminder made at that time.
 */
const harnessSwap = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN pending_swap TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN swapped_from TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN launch_harness TEXT`;
  yield* sql`ALTER TABLE threads ADD COLUMN seed_reminds INTEGER NOT NULL DEFAULT 0`;
});

// A turn recorded before Chat carried the provider's item id cannot be matched
// to a later withdrawal. Its text stays available to other readers and any
// correspondence already delivered remains independent.
const withholdCodexFinals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE turns SET unverified_final = 1
    WHERE unverified_final = 0 AND final_text IS NOT NULL AND thread_id IN (
      SELECT thread_id FROM threads WHERE launch_harness IS NULL AND harness = 'codex'
    )
  `;
  // Only Threads that swapped need their events. Sequences distinguish even multiple
  // swaps in one millisecond. Both walks seek by events_by_thread (thread_id, sequence).
  yield* sql`
    WITH changes AS (
      SELECT thread_id, 0 AS start, launch_harness AS harness
      FROM threads WHERE launch_harness IS NOT NULL
      UNION ALL
      SELECT t.thread_id, e.sequence, json_extract(e.payload_json, '$.to.harness')
      FROM threads t CROSS JOIN events e
      WHERE t.launch_harness IS NOT NULL AND e.thread_id = t.thread_id
        AND e.event_type = 'harness-swap.swapped'
    ), periods AS (
      SELECT *, lead(start, 1, 9223372036854775807)
        OVER (PARTITION BY thread_id ORDER BY start) AS finish
      FROM changes
    )
    UPDATE turns SET unverified_final = 1
    WHERE unverified_final = 0 AND final_text IS NOT NULL AND turn_id IN (
      SELECT json_extract(e.payload_json, '$.turnId')
      FROM periods p CROSS JOIN events e
      WHERE p.harness = 'codex' AND e.thread_id = p.thread_id
        AND e.sequence > p.start AND e.sequence < p.finish AND e.event_type = 'turn.started'
    )
  `;
});

/** The recent conversation and earlier pages, walked backwards by time and rowid. */
const chatHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Earlier Codex Drivers retained text without its display instruction. Only the
  // native reader can verify those answers. Preserve the original text for other readers.
  yield* sql`ALTER TABLE turns ADD COLUMN unverified_final INTEGER NOT NULL DEFAULT 0`;
  yield* withholdCodexFinals;
  yield* sql`CREATE INDEX approvals_by_answer ON approvals (thread_id, answered_at)
    WHERE answered_at IS NOT NULL AND status IN ('approved','denied')`;
  yield* sql`CREATE INDEX messages_by_time ON messages (thread_id, created_at)`;
  yield* sql`CREATE INDEX human_messages_by_time ON human_messages (sender_thread_id, created_at)`;
  yield* sql`
    CREATE INDEX turns_by_end ON turns (thread_id, ended_at)
    WHERE ended_at IS NOT NULL AND ((unverified_final = 0 AND length(final_text) > 0) OR status <> 'completed')
  `;
});

// Also upgrade a database that ran the first Chat preview (52) and then
// recorded more turns without item ids.
const chatFinalItems = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE turns ADD COLUMN final_item_id TEXT`;
  yield* withholdCodexFinals;
});

/** When the user first looked at an attention item (#869). None from before was recorded. */
const attentionSeen = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE attention_items ADD COLUMN seen_at INTEGER`;
});

/**
 * Drops settled Threads (#891): a Thread is live until it is archived, so each settled one is live
 * again, or stays archived. Their events stay, as history. What an older build left to do for them
 * is cancelled: this one has no executor for the unsettle, and no such hook events.
 */
const dropSettled = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads DROP COLUMN settled_at`;
  yield* sql`
    UPDATE effect_outbox SET status = 'cancelled', claim_owner = NULL,
      last_error = 'Cancelled because settled Threads are gone.'
    WHERE status IN ('pending', 'running') AND (
      effect_type = 'thread.unsettle-on-delivery'
      OR (effect_type IN ('hook.run', 'hook.chain')
        AND json_extract(payload_json, '$.event') IN ('post-settle', 'post-unsettle'))
    )
  `;
});

/**
 * A Message keeps what its author selected in its text (#900), as JSON. Null, as for every Message
 * sent before this: it is text alone.
 */
const messageMentions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE messages ADD COLUMN mentions TEXT`;
});

/** What the harness showed about a delivery's prompt (#900). Null: it showed nothing. */
const deliveryEvidence = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE deliveries ADD COLUMN input_id TEXT`;
  yield* sql`ALTER TABLE deliveries ADD COLUMN skill_loaded TEXT`;
});

/** Where the harness's record stood just before each send, for settling it (#909). */
const deliveryCheckpoint = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE deliveries ADD COLUMN sent_checkpoint TEXT`;
});

/**
 * Where a Thread stands among its siblings, which the user can change. Each starts where its creation
 * put it, so the order every client showed stays.
 */
const threadPosition = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE threads ADD COLUMN position INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    UPDATE threads SET position = ranked.place FROM (
      SELECT thread_id, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS place FROM threads
    ) AS ranked
    WHERE ranked.thread_id = threads.thread_id
  `;
});

/**
 * The `<regent-role>` block a headless process put in its session's instructions (#849), so the
 * reminder after a compaction leaves out a role the session already holds.
 */
const leaseSessionRole = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE leases ADD COLUMN session_role TEXT`;
});

export const migrations = {
  "1_engine_foundation": engineFoundation,
  "2_thread_identity": threadIdentity,
  "3_headless": headless,
  "4_headless_claude": headlessClaude,
  "5_delivery_modes": deliveryModes,
  "6_attention": attention,
  "7_wake_budget": wakeBudget,
  "8_session_changes": sessionChanges,
  "9_approvals": approvals,
  "10_attach": attach,
  "11_harness_registry": harnessRegistry,
  "12_crash_recovery": crashRecovery,
  "13_roles": roles,
  "14_requests": requests,
  "15_cancel_stop": cancelStop,
  "16_workspaces": workspaces,
  "17_shared_attach": sharedAttach,
  "18_batches": batches,
  "19_quiet_endings": quietEndings,
  "20_attach_origin": attachOrigin,
  "21_detach_requests": detachRequests,
  "22_retire_born": retireBorn,
  "23_harness_model": harnessModel,
  "24_attach_awaits_session": attachAwaitsSession,
  "25_turn_failures": turnFailures,
  "26_send_after": sendAfter,
  "27_paused_accounts": pausedAccounts,
  "28_delivery_send": deliverySend,
  "29_possible_repeat": possibleRepeat,
  "30_human_identity": humanIdentity,
  "31_settled": settled,
  "32_attachments_layout_failed": attachmentsLayoutFailed,
  "33_attachments_layout_opened": attachmentsLayoutOpened,
  "34_attachments_root": attachmentsRoot,
  "35_waits": waits,
  "36_wait_timeouts": waitTimeouts,
  "37_wait_kill_intent": waitKillIntent,
  "38_workspace_branch_created": workspaceBranchCreated,
  "39_drop_workspace_branch_created": dropWorkspaceBranchCreated,
  "40_request_recipients": requestRecipients,
  "41_workspace_branch_made": workspaceBranchMade,
  "42_attachments_layout": attachmentsLayout,
  "43_attachments_show_in_apps": attachmentsShowInApps,
  "44_pull_requests": pullRequests,
  "45_pull_requests_closed_at": pullRequestsClosedAt,
  "46_pull_requests_per_checkout": pullRequestsPerCheckout,
  "47_thread_effort": threadEffort,
  "48_request_kind_create": requestKindCreate,
  "49_request_awaits_attach": requestAwaitsAttach,
  "50_request_summary": requestSummary,
  "51_harness_swap": harnessSwap,
  "52_chat_history": chatHistory,
  "53_chat_final_items": chatFinalItems,
  "54_attention_seen": attentionSeen,
  "55_drop_settled": dropSettled,
  "56_message_mentions": messageMentions,
  "57_delivery_evidence": deliveryEvidence,
  "58_thread_position": threadPosition,
  "59_delivery_checkpoint": deliveryCheckpoint,
  "60_lease_session_role": leaseSessionRole,
  "61_pull_request_links": pullRequestLinks,
};
