/** A Layout executor that records its calls: the fake Rex executor for Attach tests. */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  type LayoutCommand,
  type LayoutExecutor,
  LayoutFailed,
  type LayoutRequest,
  type PeekRequest,
} from "../src/attach/Layout.ts";

export interface FakeLayout {
  readonly layout: LayoutExecutor;
  readonly opens: Array<{
    readonly request: LayoutRequest;
    readonly layout: LayoutCommand | undefined;
  }>;
  /**
   * Resolves once `opens` holds at least `count` opens. An Attach's open effect runs until its
   * wrapper reports the TUI running, so a test awaits this, not a drain, for the Layout's open.
   */
  readonly opened: (count: number) => Effect.Effect<void>;
  readonly focuses: Array<string>;
  readonly peeks: Array<{
    readonly request: PeekRequest;
    readonly layout: LayoutCommand | undefined;
  }>;
  /** Runs at each open, before it returns, to look at the world as the Layout sees it. */
  onOpen: (() => void) | undefined;
  /** Set to make each open and Peek fail as a Layout that exits with an error does. */
  failWith: string | undefined;
  /** Runs inside each open, before it fails or returns: a Layout starting its `command`. */
  whileOpen: ((request: LayoutRequest) => Effect.Effect<void>) | undefined;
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
    peeks: [],
    onOpen: undefined,
    failWith: undefined,
    whileOpen: undefined,
    layout: {
      open: (request, layout) =>
        Effect.suspend(() => {
          fake.onOpen?.();
          fake.opens.push({ request, layout });
          Deferred.doneUnsafe(waiterFor(fake.opens.length), Effect.void);
          const failWith = fake.failWith;
          return (fake.whileOpen?.(request) ?? Effect.void).pipe(
            Effect.andThen(
              failWith === undefined
                ? Effect.void
                : Effect.fail(new LayoutFailed({ detail: failWith })),
            ),
          );
        }),
      focus: (block) =>
        Effect.sync(() => {
          fake.focuses.push(block);
        }),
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
