/**
 * Enter in `regent tui`: `regent peek <thread>` in a Rex split beside the TUI (#44, story 121),
 * through the Rex executor port (`Layout.ts`).
 */
import * as Effect from "effect/Effect";
import type { LayoutExecutor } from "../attach/Layout.ts";
import type { FleetThread } from "./fleetModel.ts";

export interface PeekInRexOptions {
  readonly rex: Pick<LayoutExecutor, "split">;
  /** The TUI's own Rex block (`REX_BLOCK`), or undefined outside Rex. */
  readonly anchor: string | undefined;
  /** How to run this regent: the Node binary and the CLI script. */
  readonly regent: ReadonlyArray<string>;
  readonly cwd: string;
}

/** Opens Peek beside the TUI, resolving with a status line or rejecting with why it could not. */
export const peekInRex =
  (options: PeekInRexOptions) =>
  (thread: FleetThread): Promise<string> => {
    const { anchor } = options;
    if (anchor === undefined) {
      return Promise.reject(
        new Error(
          `regent tui is not running in Rex, so it cannot open a split. Run regent peek ${thread.project}/${thread.name} instead.`,
        ),
      );
    }
    return Effect.runPromise(
      options.rex
        .split({
          anchor,
          argv: [...options.regent, "peek", thread.id],
          cwd: options.cwd,
          label: `peek ${thread.name}`,
        })
        .pipe(
          Effect.as(`Peek on ${thread.name} opened beside.`),
          Effect.catchTags({ LayoutFailed: (failed) => Effect.die(new Error(failed.detail)) }),
        ),
    );
  };
