/** A Layout executor that records its calls: the fake Rex executor for Attach tests. */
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
  const fake: FakeLayout = {
    opens: [],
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
