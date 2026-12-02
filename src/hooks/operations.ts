/** The Hooks module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import * as Config from "../config/Config.ts";
import { queryOperation } from "../engine/Operation.ts";
import { ConfiguredHook, HookProblem } from "./hookConfig.ts";

export const HOOK_LIST = "hook.list";
export const HOOK_TEST = "hook.test";

/** Where a command was run, as `regent roles` takes it. */
const Where = {
  cwd: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
};

/** `regent hooks`: every Hook a Project's Threads can run, global, Project, and each Role's. */
export const HookList = queryOperation(HOOK_LIST, {
  input: Schema.Struct(Where),
  result: Schema.Struct({
    /** The Project whose Hooks these are, or null for global Hooks only. */
    project: Schema.NullOr(Schema.String),
    hooks: Schema.Array(ConfiguredHook),
    problems: Schema.Array(HookProblem),
  }),
});

/** One Hook `regent hooks test` would run, and what it would read on stdin. */
const HookPreview = Schema.Struct({
  ...ConfiguredHook.fields,
  cwd: Schema.String,
  input: Schema.Unknown,
});

export type HookPreview = typeof HookPreview.Type;

/** `regent hooks test <event> <thread>`: what the event would run now, run without. */
export const HookTest = queryOperation(HOOK_TEST, {
  input: Schema.Struct({ ...Where, event: Config.HookEvent, ref: Schema.String }),
  result: Schema.Struct({
    event: Config.HookEvent,
    threadId: Schema.String,
    hooks: Schema.Array(HookPreview),
    problems: Schema.Array(HookProblem),
  }),
});
