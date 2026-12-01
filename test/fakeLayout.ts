/** A Layout executor that records its calls: the fake Rex executor for Attach tests. */
import * as Effect from "effect/Effect";
import type { LayoutExecutor, LayoutRequest, SplitRequest } from "../src/attach/Layout.ts";

export interface FakeLayout {
  readonly layout: LayoutExecutor;
  readonly opens: Array<{ readonly request: LayoutRequest; readonly script: string | undefined }>;
  readonly focuses: Array<string>;
  readonly splits: Array<SplitRequest>;
  /** Runs at each open, before it returns, to look at the world as the Layout sees it. */
  onOpen: (() => void) | undefined;
}

export const makeFakeLayout = (): FakeLayout => {
  const fake: FakeLayout = {
    opens: [],
    focuses: [],
    splits: [],
    onOpen: undefined,
    layout: {
      open: (request, script) =>
        Effect.sync(() => {
          fake.onOpen?.();
          fake.opens.push({ request, script });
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
