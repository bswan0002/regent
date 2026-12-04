/** The fake layout's `opened` milestone, which attach tests await in place of a poll. */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { LayoutRequest } from "../src/attach/Layout.ts";
import { makeFakeLayout } from "./fakeLayout.ts";

const request = { thread: { id: "thread-1" } } as unknown as LayoutRequest;

describe("the fake layout's opened", () => {
  it.effect(
    "resolves once the opens reach the count, and at once for a count already reached",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeLayout();
        const second = yield* fake.opened(2).pipe(Effect.forkChild);
        yield* fake.layout.open(request, undefined);
        yield* Effect.yieldNow;
        expect(second.pollUnsafe()).toBeUndefined();

        yield* fake.layout.open(request, undefined);
        yield* Fiber.join(second);
        expect(fake.opens).toHaveLength(2);
        yield* fake.opened(1);
        yield* fake.opened(2);
      }),
  );
});
