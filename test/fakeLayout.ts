/** A layout executor that records its calls: the fake Rex executor for attach tests. */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  type LayoutCommand,
  type LayoutExecutor,
  type OpenLayout,
  LayoutFailed,
  RexTooOld,
  type LayoutRequest,
  type PeekRequest,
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
  /** The blocks each connected Rex app was asked to show (#783). */
  readonly shows: Array<string>;
  /**
   * The blocks Rex no longer has open, as after a close in the Rex app (#493). A focus of one
   * fails as `rex focus` does.
   */
  readonly closedBlocks: Set<string>;
  /** Set to make `blockOpen` fail, as when Rex cannot say. */
  blockOpenFails: boolean;
  /** Set to make `supported` fail with it, as a Rex older than regent's floor does (#755). */
  rexTooOld: string | undefined;
  readonly peeks: Array<{
    readonly request: PeekRequest;
    readonly layout: LayoutCommand | undefined;
  }>;
  /** Runs at each open, before it returns, to look at the world as the layout sees it. */
  onOpen: (() => void) | undefined;
  /** Set to make each open and peek fail as a layout that exits with an error does. */
  failWith: string | undefined;
  /** Runs inside each open, before it fails or returns: a layout starting its `command`. */
  whileOpen: ((request: LayoutRequest) => Effect.Effect<void>) | undefined;
  /** Set to run each open on a real executor, such as the Rex layout, after recording it. */
  realOpen: LayoutExecutor["open"] | undefined;
}

export const makeFakeLayout = (): FakeLayout => {
  const waiting = new Map<number, Deferred.Deferred<void>>();
  const waiterFor = (count: number) => {
    let waiter = waiting.get(count);
    if (waiter === undefined) {
      waiter = Deferred.makeUnsafe<void>();
      waiting.set(count, waiter);
    }
    return waiter;
  };
  const fake: FakeLayout = {
    opens: [],
    opened: (count) =>
      Effect.suspend(() =>
        fake.opens.length >= count ? Effect.void : Deferred.await(waiterFor(count)),
      ),
    focuses: [],
    focusOrigins: [],
    shows: [],
    closedBlocks: new Set(),
    blockOpenFails: false,
    rexTooOld: undefined,
    peeks: [],
    onOpen: undefined,
    failWith: undefined,
    whileOpen: undefined,
    realOpen: undefined,
    layout: {
      open: (request, layout) =>
        Effect.suspend(() => {
          fake.onOpen?.();
          fake.opens.push({ request, layout });
          Deferred.doneUnsafe(waiterFor(fake.opens.length), Effect.void);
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
      peek: (request, layout) =>
        Effect.suspend(() => {
          fake.peeks.push({ request, layout });
          const failWith = fake.failWith;
          return failWith === undefined
            ? Effect.void
            : Effect.fail(new LayoutFailed({ detail: failWith }));
        }),
    },
  };
  return fake;
};
