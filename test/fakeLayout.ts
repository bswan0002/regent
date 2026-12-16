/** A layout executor that records its calls: the fake Rex executor for attach tests. */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  type BlockState,
  type LayoutExecutor,
  type OpenLayout,
  LayoutFailed,
  RexTooOld,
  type LayoutRequest,
} from "../src/attach/Layout.ts";

export interface FakeLayout {
  readonly layout: LayoutExecutor;
  readonly opens: Array<{
    readonly request: LayoutRequest;
    readonly layout: OpenLayout;
  }>;
  /**
   * Resolves once `opens` holds at least `count` opens. An attach's open effect runs until its
   * wrapper reports the TUI running, so a test awaits this, not a drain, for the layout's open.
   */
  readonly opened: (count: number) => Effect.Effect<void>;
  readonly focuses: Array<string>;
  /** Each focus's origin, the block it was asked from, in the order of `focuses`. */
  readonly focusOrigins: Array<string | undefined>;
  readonly shows: Array<string>;
  /**
   * The blocks Rex no longer has open, as after a close in the Rex app (#493). A focus of one
   * fails as `rex focus` does.
   */
  readonly closedBlocks: Set<string>;
  /** Set to make `blockOpen` and `blocksOpen` fail, as when Rex cannot say. */
  blockOpenFails: boolean;
  /** Each `blocksOpen` call's blocks: the block watch's checks, one `rex` call each. */
  readonly checks: Array<ReadonlyArray<string>>;
  /** How many `watchBlocks` streams run now, and how many have started. */
  readonly streams: { running: number; started: number };
  /**
   * Resolves once `streams.started` is at least `count`. The block watch starts its stream on a
   * fiber of its own, not an outbox effect, so a test awaits this, not a drain, for the stream.
   */
  readonly streamed: (count: number) => Effect.Effect<void>;
  /**
   * Plays a Rex event in the session every block is in (`FAKE_REX_SESSION`) on each running
   * stream. Resolves once the watch has acted on it, which a drain cannot see.
   */
  readonly change: (session?: string) => Effect.Effect<void>;
  /** Closes the block as the Rex app does, and plays the event of it: `change` after the close. */
  readonly closeBlock: (block: string) => Effect.Effect<void>;
  /** Ends every running stream, as Rex's server going away does. */
  readonly endStreams: (detail: string) => void;
  /** Set to make `supported` fail with it, as a Rex older than regent's floor does (#755). */
  rexTooOld: string | undefined;
  /** Runs at each open, before it returns, to look at the world as the layout sees it. */
  onOpen: (() => void) | undefined;
  /** Set to make each open fail as a layout that exits with an error does. */
  failWith: string | undefined;
  /** Runs inside each open, before it fails or returns: a layout starting its `command`. */
  whileOpen: ((request: LayoutRequest) => Effect.Effect<void>) | undefined;
  /** Set to run each open on a real executor, such as the Rex layout, after recording it. */
  realOpen: LayoutExecutor["open"] | undefined;
}

/** The session the fake's Rex says every open block is in. */
const FAKE_REX_SESSION = "session:fake";

export const makeFakeLayout = (): FakeLayout => {
  const listeners = new Set<{
    readonly onChange: (session: string) => Effect.Effect<void>;
    readonly end: (detail: string) => void;
  }>();
  /** A deferred per count, done when the count reaches it: `opened` and `streamed` await one. */
  const waitersFor = () => {
    const waiting = new Map<number, Deferred.Deferred<void>>();
    return (count: number) => {
      let waiter = waiting.get(count);
      if (waiter === undefined) {
        waiter = Deferred.makeUnsafe<void>();
        waiting.set(count, waiter);
      }
      return waiter;
    };
  };
  const openWaiterFor = waitersFor();
  const streamWaiterFor = waitersFor();
  const fake: FakeLayout = {
    opens: [],
    opened: (count) =>
      Effect.suspend(() =>
        fake.opens.length >= count ? Effect.void : Deferred.await(openWaiterFor(count)),
      ),
    focuses: [],
    focusOrigins: [],
    shows: [],
    closedBlocks: new Set(),
    blockOpenFails: false,
    checks: [],
    streams: { running: 0, started: 0 },
    streamed: (count) =>
      Effect.suspend(() =>
        fake.streams.started >= count ? Effect.void : Deferred.await(streamWaiterFor(count)),
      ),
    change: (session = FAKE_REX_SESSION) =>
      Effect.suspend(() =>
        Effect.forEach([...listeners], ({ onChange }) => onChange(session), { discard: true }),
      ),
    closeBlock: (block) =>
      Effect.suspend(() => {
        fake.closedBlocks.add(block);
        return fake.change();
      }),
    endStreams: (detail) => {
      // A Set may lose the element it is on: each end deletes its own.
      for (const listener of listeners) listener.end(detail);
    },
    rexTooOld: undefined,
    onOpen: undefined,
    failWith: undefined,
    whileOpen: undefined,
    realOpen: undefined,
    layout: {
      open: (request, layout) =>
        Effect.suspend(() => {
          fake.onOpen?.();
          fake.opens.push({ request, layout });
          Deferred.doneUnsafe(openWaiterFor(fake.opens.length), Effect.void);
          if (fake.realOpen !== undefined) return fake.realOpen(request, layout);
          const failWith = fake.failWith;
          return (fake.whileOpen?.(request) ?? Effect.void).pipe(
            Effect.andThen(
              failWith === undefined
                ? Effect.void
                : Effect.fail(new LayoutFailed({ detail: failWith })),
            ),
          );
        }),
      focus: (block, origin) =>
        Effect.suspend(() => {
          fake.focuses.push(block);
          fake.focusOrigins.push(origin);
          return fake.closedBlocks.has(block)
            ? Effect.fail(new LayoutFailed({ detail: `block ${block} not found`, code: 3 }))
            : Effect.void;
        }),
      show: (block) =>
        Effect.sync(() => {
          fake.shows.push(block);
        }),
      supported: Effect.suspend(() =>
        fake.rexTooOld === undefined
          ? Effect.void
          : Effect.fail(new RexTooOld({ detail: fake.rexTooOld })),
      ),
      blockOpen: (block) =>
        Effect.suspend(() =>
          fake.blockOpenFails
            ? Effect.fail(new LayoutFailed({ detail: "no Rex server is running" }))
            : Effect.succeed(!fake.closedBlocks.has(block)),
        ),
      blocksOpen: (blocks) =>
        Effect.suspend(() => {
          fake.checks.push(blocks);
          if (fake.blockOpenFails) {
            return Effect.fail(new LayoutFailed({ detail: "no Rex server is running" }));
          }
          return Effect.succeed(
            new Map(
              blocks.map((block): readonly [string, BlockState] => [
                block,
                fake.closedBlocks.has(block)
                  ? { open: false }
                  : { open: true, session: FAKE_REX_SESSION },
              ]),
            ),
          );
        }),
      watchBlocks: (onChange) =>
        Effect.callback<never, LayoutFailed>((resume) => {
          const listener = {
            onChange,
            end: (detail: string) => {
              listeners.delete(listener);
              fake.streams.running -= 1;
              resume(Effect.fail(new LayoutFailed({ detail })));
            },
          };
          listeners.add(listener);
          fake.streams.running += 1;
          fake.streams.started += 1;
          Deferred.doneUnsafe(streamWaiterFor(fake.streams.started), Effect.void);
          return Effect.sync(() => {
            if (listeners.delete(listener)) fake.streams.running -= 1;
          });
        }),
    },
  };
  return fake;
};
