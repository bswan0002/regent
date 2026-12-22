/**
 * One Daemon's watch on the Rex blocks its attached TUIs run in (#493): whether Rex has closed
 * them, for every attach at once.
 *
 * Rex says a block is closed only when asked: a person who closes a tab in the Rex app can undo
 * it for about a minute, and Rex holds the tab's programs, running and out of every window, until
 * then. Its `block_closed` event comes only once the block is freed; what comes at the close is a
 * change to its session's view. So Rex's events are hints, never closes: each change to a session
 * that holds a watched block asks Rex about every watched block, in one `rex` call
 * (`LayoutExecutor.blocksOpen`), and only Rex's answer that no open block has a block's ID closes
 * its attach (#755).
 *
 * One `rex events` stream serves every attach, and runs only while there is a block to watch. Its
 * end, or a failure to start it, says nothing of any block: the watch asks Rex every
 * FALLBACK_INTERVAL until the stream is back, after a backoff, and asks again once it is, for what
 * changed while it was down. While it runs, the watch still asks every BACKSTOP_INTERVAL, for a
 * change the stream did not deliver, such as one between starting it and Rex's first event.
 *
 * Each attach's own watch effect still checks its TUI's process every 2 s, as before: it tells the
 * watch which block to follow (`observe`), reads what Rex last said of it, and records a Rex
 * failure once.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { LayoutExecutor } from "./Layout.ts";

/** An attach whose TUI closes with its Rex block. */
export interface WatchedAttach {
  readonly attachId: string;
  readonly threadId: string;
  readonly block: string;
}

/** What Rex last said of a block: open, closed, or why it could not say. Open until it says. */
export type Observed = "open" | "closed" | { readonly failed: string };

export interface BlockWatch {
  /** Follows the attach's block from now on, and says what Rex last said of it. */
  readonly observe: (attach: WatchedAttach) => Effect.Effect<Observed>;
  /** A cheap peek must not consume a transient failure before the executor reports it. */
  readonly quiet: (block: string) => boolean;
  /** Stops following the attach; the stream stops with the last one. */
  readonly forget: (attachId: string) => Effect.Effect<void>;
}

export interface BlockWatchOptions<E> {
  readonly layout: Pick<LayoutExecutor, "blocksOpen" | "watchBlocks">;
  /** Rex has closed the attach's block. Called once per attach, again only if it failed. */
  readonly closed: (attach: WatchedAttach) => Effect.Effect<unknown, E>;
}

/** How often Rex is asked while its event stream is down. The watch effect's interval, as before. */
const FALLBACK_INTERVAL = Duration.seconds(2);
/** How often Rex is asked while its event stream runs, for a change it did not deliver. */
const BACKSTOP_INTERVAL = Duration.seconds(30);
/**
 * After the stream starts, Rex is asked again at each of these, for a change made before Rex
 * subscribed it: Rex says nothing when it has, so the delays stand in for that word.
 */
const SETTLE_DELAYS = [Duration.seconds(1), Duration.seconds(5)];
const BACKOFF_FIRST = Duration.seconds(1);
const BACKOFF_MAX = Duration.seconds(30);
/** A stream that ran this long resets the backoff: it failed, not its start. */
const BACKOFF_RESET = Duration.seconds(10);

export const makeBlockWatch = Effect.fn("BlockWatch.make")(function* <E>(
  options: BlockWatchOptions<E>,
) {
  const scope = yield* Effect.scope;
  const attaches = new Map<string, WatchedAttach>();
  const states = new Map<string, Observed>();
  /** The session each open block is in, when Rex said: a change elsewhere cannot close it. */
  const sessions = new Map<string, string>();
  /**
   * The last failure Rex had for each block since its attach's watch last read it, so a check
   * that succeeds before that read does not hide it (#755).
   */
  const unread = new Map<string, string>();
  /** The last check failed: the next is not left to an event or the backstop. */
  let failing = false;
  /** Attaches whose close was reported, so a later check does not report it again. */
  const reported = new Set<string>();
  let streamUp = false;
  let lastChecked = 0;
  let supervisor: Fiber.Fiber<unknown, unknown> | undefined;

  // Asks are counted: a check serves every ask made before it began.
  let asked = 0;
  let served = 0;
  let wake = Deferred.makeUnsafe<void>();
  const waiters: Array<{ readonly ask: number; readonly done: Deferred.Deferred<void> }> = [];

  const ask = (): number => {
    asked += 1;
    Deferred.doneUnsafe(wake, Effect.void);
    return asked;
  };
  /** Waits until a check that began after the ask has ended, and its closes are reported. */
  const servedAt = (n: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (served >= n) return Effect.void;
      const done = Deferred.makeUnsafe<void>();
      waiters.push({ ask: n, done });
      return Deferred.await(done);
    });

  /** Whether a change in the session can close a watched block. */
  const concerns = (session: string) => {
    for (const { block } of attaches.values()) {
      const known = sessions.get(block);
      if (known === undefined || known === session) return true;
    }
    return false;
  };

  /** Asks Rex about every watched block, and reports each attach whose block it closed. */
  const check = Effect.gen(function* () {
    const watched = [...attaches.values()];
    const blocks = [...new Set(watched.map((attach) => attach.block))];
    if (blocks.length === 0) return;
    const answer = yield* options.layout.blocksOpen(blocks).pipe(Effect.result);
    failing = answer._tag === "Failure";
    lastChecked = yield* Clock.currentTimeMillis;
    for (const block of blocks) {
      const state =
        answer._tag === "Failure"
          ? { failed: answer.failure.detail }
          : (answer.success.get(block) ?? { failed: `Rex said nothing of ${block}` });
      if ("failed" in state) {
        failing = true;
        states.set(block, { failed: state.failed });
        unread.set(block, state.failed);
      } else if (state.open) {
        states.set(block, "open");
        if (state.session === undefined) sessions.delete(block);
        else sessions.set(block, state.session);
      } else {
        states.set(block, "closed");
        sessions.delete(block);
      }
    }
    for (const attach of watched) {
      if (states.get(attach.block) !== "closed" || reported.has(attach.attachId)) continue;
      yield* options.closed(attach).pipe(
        Effect.tap(() => Effect.sync(() => reported.add(attach.attachId))),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not report an attached TUI's closed Rex block", {
            attachId: attach.attachId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }
  });

  /** One check at a time; asks made during a check wait for the next. */
  const checker = Effect.forever(
    Effect.gen(function* () {
      yield* Deferred.await(wake);
      wake = Deferred.makeUnsafe<void>();
      const serving = asked;
      yield* check;
      served = serving;
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]!;
        if (waiter.ask > served) continue;
        waiters.splice(i, 1);
        Deferred.doneUnsafe(waiter.done, Effect.void);
      }
    }),
  );

  const onChange = (session: string): Effect.Effect<void> =>
    concerns(session) ? servedAt(ask()) : Effect.void;

  /** Rex's event stream, again after each end, with a backoff. */
  const stream = Effect.gen(function* () {
    let backoff = BACKOFF_FIRST;
    while (true) {
      const started = yield* Clock.currentTimeMillis;
      streamUp = true;
      // What changed while it was down, and what changes before Rex subscribes it.
      ask();
      const settle = yield* Effect.forEach(
        SETTLE_DELAYS,
        (delay, i) =>
          Effect.sleep(i === 0 ? delay : Duration.subtract(delay, SETTLE_DELAYS[i - 1]!)).pipe(
            Effect.andThen(Effect.sync(ask)),
          ),
        { discard: true },
      ).pipe(Effect.forkChild);
      const lost = yield* Effect.flip(options.layout.watchBlocks(onChange));
      streamUp = false;
      yield* Fiber.interrupt(settle);
      const ran = (yield* Clock.currentTimeMillis) - started;
      if (ran >= Duration.toMillis(BACKOFF_RESET)) backoff = BACKOFF_FIRST;
      yield* Effect.logWarning(
        "Rex's event stream ended: regent asks Rex about attached TUIs' blocks every 2 s until it is back",
        { detail: lost.detail, retryIn: Duration.format(backoff) },
      );
      yield* Effect.sleep(backoff);
      backoff = Duration.min(Duration.times(backoff, 2), BACKOFF_MAX);
    }
  });

  /**
   * Asks Rex every FALLBACK_INTERVAL while the stream is down or Rex's last answer failed, and
   * every BACKSTOP_INTERVAL while it runs.
   */
  const ticker = Effect.forever(
    Effect.gen(function* () {
      yield* Effect.sleep(FALLBACK_INTERVAL);
      const now = yield* Clock.currentTimeMillis;
      if (!streamUp || failing || now - lastChecked >= Duration.toMillis(BACKSTOP_INTERVAL)) {
        ask();
      }
    }),
  );

  const start = Effect.suspend(() => {
    if (supervisor !== undefined) return Effect.void;
    // The fiber's own end clears it only while it is still the watch's: a forget may have
    // interrupted it, and an observe started the next.
    const own: { fiber?: Fiber.Fiber<unknown, unknown> } = {};
    return Effect.all([checker, stream, ticker], { concurrency: "unbounded", discard: true }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (supervisor !== undefined && supervisor !== own.fiber) return;
          supervisor = undefined;
          streamUp = false;
          // Nothing is left to check: a wait for a check ends with the watch.
          served = asked;
          for (const waiter of waiters.splice(0)) Deferred.doneUnsafe(waiter.done, Effect.void);
        }),
      ),
      Effect.forkIn(scope),
      Effect.tap((fiber) =>
        Effect.sync(() => {
          own.fiber = fiber;
          supervisor = fiber;
        }),
      ),
      Effect.asVoid,
    );
  });

  const forgetBlockIfUnwatched = (block: string) => {
    for (const attach of attaches.values()) if (attach.block === block) return;
    states.delete(block);
    sessions.delete(block);
    unread.delete(block);
  };

  const watch: BlockWatch = {
    quiet: (block) => !unread.has(block) && (states.get(block) ?? "open") === "open",
    observe: (attach) =>
      Effect.suspend(() => {
        const known = attaches.get(attach.attachId);
        if (known?.block === attach.block) {
          const state = states.get(attach.block) ?? "open";
          const failed = unread.get(attach.block);
          unread.delete(attach.block);
          return Effect.succeed(state === "closed" || failed === undefined ? state : { failed });
        }
        attaches.set(attach.attachId, attach);
        if (known !== undefined) forgetBlockIfUnwatched(known.block);
        ask();
        return start.pipe(Effect.as(states.get(attach.block) ?? "open"));
      }),
    forget: (attachId) =>
      Effect.suspend(() => {
        const known = attaches.get(attachId);
        if (known === undefined) return Effect.void;
        attaches.delete(attachId);
        reported.delete(attachId);
        forgetBlockIfUnwatched(known.block);
        if (attaches.size > 0 || supervisor === undefined) return Effect.void;
        const fiber = supervisor;
        supervisor = undefined;
        return Fiber.interrupt(fiber);
      }),
  };
  return watch;
});
