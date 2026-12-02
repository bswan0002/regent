/** A Layout executor that records its calls: the fake Rex executor for Attach tests. */
import * as Effect from "effect/Effect";
import {
  type LayoutCommand,
  type LayoutExecutor,
  LayoutFailed,
  type LayoutRequest,
  type SplitRequest,
} from "../src/attach/Layout.ts";

export interface FakeLayout {
  readonly layout: LayoutExecutor;
  readonly opens: Array<{
    readonly request: LayoutRequest;
    readonly layout: LayoutCommand | undefined;
  }>;
  readonly focuses: Array<string>;
  readonly splits: Array<SplitRequest>;
  /** Runs at each open, before it returns, to look at the world as the Layout sees it. */
  onOpen: (() => void) | undefined;
  /** Set to make each open fail as a Layout that exits with an error does. */
  failWith: string | undefined;
}

export const makeFakeLayout = (): FakeLayout => {
  const fake: FakeLayout = {
    opens: [],
    focuses: [],
    splits: [],
    onOpen: undefined,
    failWith: undefined,
    layout: {
      open: (request, layout) =>
        Effect.suspend(() => {
          fake.onOpen?.();
          fake.opens.push({ request, layout });
          return fake.failWith === undefined
            ? Effect.void
            : Effect.fail(new LayoutFailed({ detail: fake.failWith }));
        }),
      focus: (block) =>
        Effect.sync(() => {
          fake.focuses.push(block);
        }),
      split: (request) =>
        Effect.sync(() => {
          fake.splits.push(request);
        }),
    },
  };
  return fake;
};
