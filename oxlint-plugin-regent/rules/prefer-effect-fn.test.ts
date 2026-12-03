import { ruleTester } from "../test/ruleTester.ts";
import rule from "./prefer-effect-fn.ts";

const EFFECT_FN =
  'Use Effect.fn("Service.operation") for reusable Effect functions. Reserve Effect.fnUntraced for documented hot paths or an existing span; keep Effect.gen for inline programs.';

ruleTester.run("prefer-effect-fn", rule, {
  valid: [
    {
      name: "allows inline programs and layer construction",
      code: `
    import * as Effect from "effect/Effect";
    import * as Layer from "effect/Layer";
    export const program = Effect.gen(function* () { yield* Effect.void; });
    export const layer = Layer.effectDiscard(Effect.gen(function* () { yield* Effect.void; }));
  `,
    },
    {
      name: "allows named functions and deliberate untraced functions",
      code: `
    import * as Effect from "effect/Effect";
    export const read = Effect.fn("Files.read")(function* () { yield* Effect.void; });
    export const chunk = Effect.fnUntraced(function* () { yield* Effect.void; });
  `,
    },
    {
      name: "allows inline combinator callbacks",
      code: `
    import * as Effect from "effect/Effect";
    export const program = Effect.void.pipe(Effect.flatMap(() => Effect.gen(function* () {
      yield* Effect.void;
    })));
  `,
    },
    {
      name: "allows inline option and error callbacks",
      code: `
    import * as Effect from "effect/Effect";
    import * as Option from "effect/Option";
    export const program = Option.match(Option.none(), {
      onNone: () => Effect.gen(function* () { yield* Effect.void; }),
      onSome: () => Effect.void,
    });
    export const recovered = Effect.fail({ _tag: "Failed" }).pipe(Effect.catchTags({
      Failed: () => Effect.gen(function* () { yield* Effect.void; }),
    }));
  `,
    },
    {
      name: "allows reference default-value callbacks",
      code: `
    import * as Context from "effect/Context";
    import * as Effect from "effect/Effect";
    export const Default = Context.Reference("Default", {
      defaultValue: () => Effect.gen(function* () { yield* Effect.void; }),
    });
  `,
    },
    {
      name: "does not mistake other namespaces or shadowed locals for Effect",
      code: `
    import * as Effect from "effect/Effect";
    const Other = { gen: (body: () => unknown) => body() };
    export const other = () => Other.gen(function* () {});
    export function scoped(Effect: typeof Other) {
      return Effect.gen(function* () {});
    }
    export const effect = Effect.void;
  `,
    },
    {
      name: "leaves functions with synchronous setup for manual review",
      code: `
    import * as Effect from "effect/Effect";
    export const read = () => {
      const state = new Map();
      return Effect.gen(function* () { yield* Effect.void; return state; });
    };
  `,
    },
    {
      name: "allows getters that expose an effect value",
      code: `
    import * as Effect from "effect/Effect";
    export class Service {
      get read() { return Effect.gen(function* () { yield* Effect.void; }); }
    }
  `,
    },
  ],
  invalid: [
    ...["onSome", "onNone", "onSuccess", "onFailure", "defaultValue"].map((name) => ({
      name: `reports service members named ${name}`,
      code: `
      import * as Effect from "effect/Effect";
      export const service = Service.of({
        ${name}: () => Effect.gen(function* () { yield* Effect.void; }),
      });
    `,
      errors: [{ message: EFFECT_FN }],
    })),
    {
      name: "reports a named arrow wrapper",
      code: `
    import * as Effect from "effect/Effect";
    export const read = (path: string) => Effect.gen(function* () {
      yield* Effect.void;
      return path;
    });
  `,
      errors: [{ message: EFFECT_FN, line: 3, column: 24 }],
    },
    {
      name: "reports a block-bodied wrapper",
      code: `
    import * as Effect from "effect/Effect";
    export const read = () => { return Effect.gen(function* () { yield* Effect.void; }); };
  `,
      errors: [{ message: EFFECT_FN }],
    },
    {
      name: "reports a declaration with pipe transforms",
      code: `
    import * as Effect from "effect/Effect";
    export function read() {
      return Effect.gen(function* () { yield* Effect.void; }).pipe(Effect.asVoid);
    }
  `,
      errors: [{ message: EFFECT_FN }],
    },
    {
      name: "reports a function expression",
      code: `
    import * as Effect from "effect/Effect";
    export const read = function() { return Effect.gen(function* () { yield* Effect.void; }); };
  `,
      errors: [{ message: EFFECT_FN }],
    },
    {
      name: "reports service members",
      code: `
    import * as Effect from "effect/Effect";
    export const service = {
      read: () => Effect.gen(function* () { yield* Effect.void; }),
    };
  `,
      errors: [{ message: EFFECT_FN }],
    },
    {
      name: "reports class fields",
      code: `
    import * as Effect from "effect/Effect";
    export class Service {
      read = () => Effect.gen(function* () { yield* Effect.void; });
    }
  `,
      errors: [{ message: EFFECT_FN }],
    },
    {
      name: "recognizes namespace aliases",
      code: `
    import * as Eff from "effect/Effect";
    export const read = () => Eff.gen(function* () { yield* Eff.void; });
  `,
      errors: [{ message: EFFECT_FN }],
    },
    {
      name: "recognizes bare-package Effect imports",
      code: `
    import { Effect } from "effect";
    export const read = () => Effect.gen(function* () { yield* Effect.void; });
  `,
      errors: [{ message: EFFECT_FN }],
    },
    {
      name: "recognizes a direct gen import",
      code: `
    import { gen, void as noop } from "effect/Effect";
    export const read = () => gen(function* () { yield* noop; });
  `,
      errors: [{ message: EFFECT_FN }],
    },
    {
      name: "reports class methods",
      code: `
    import * as Effect from "effect/Effect";
    export class Service {
      read() { return Effect.gen(function* () { yield* Effect.void; }); }
    }
  `,
      errors: [{ message: EFFECT_FN }],
    },
  ],
});
