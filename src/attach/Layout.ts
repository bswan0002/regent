/**
 * The Layout executor port, regent's one port onto Rex: how an Attach opens the native TUI in
 * Rex, how a second Attach focuses it (#1, "Attach / Detach and the attached-run wrapper"), and
 * how `regent tui` opens Peek in a split beside itself (#54). Tests swap in a fake that records
 * the calls and plays `regent attach --here`.
 *
 * A Layout is a command (ADR-0013): a Role's or Project's `layout`, an argv or a script path. It
 * gets the Layout request as JSON on stdin and must start `command` in some Rex block, in `cwd`.
 * Without one, the default Layout opens a new Rex tab named after the Thread, right after the
 * Origin's tab when the Origin is in the Project's Rex session (#159), otherwise at the end of the
 * Project's session, creating the session if it does not exist. The new tab takes focus only
 * when the request says to.
 *
 * t3code has no TUI handoff and no terminal multiplexer (ADR-0003); its counterpart of the
 * Origin is the `panelRef` a subagent opens beside. Deviation from #1: the request carries no
 * `env` and no credential. `command` is `regent attach <id> --here`, which makes its own token
 * and sends it to the Daemon over the socket, so the launch token never appears in a command
 * line, a script's input, or a Rex block's env.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs short-lived `rex` and Layout command children with stdin input, as the notify port does.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import type { RequestedBy } from "./operations.ts";

/** What a Layout gets on stdin. Fields may be added; `version` changes only when one changes. */
export interface LayoutRequest {
  readonly version: 1;
  readonly thread: { readonly id: string; readonly name: string };
  readonly project: { readonly name: string; readonly root: string; readonly rexSession: string };
  readonly harness: HarnessName;
  readonly cwd: string;
  /** The Rex block the Attach was asked from, when the asker named one. */
  readonly origin: { readonly block: string } | null;
  /** The Thread's Parent, with the block its TUI runs in while it is Attached. */
  readonly parent: {
    readonly id: string;
    readonly name: string;
    readonly block: string | null;
  } | null;
  readonly requestedBy: RequestedBy;
  /** Whether the new block should take focus. */
  readonly focus: boolean;
  /**
   * `regent attach <id> --here`, with absolute paths to Node and regent and the Daemon's state
   * and config directories. Run it as is, with no shell, in the block the Layout chooses.
   */
  readonly command: ReadonlyArray<string>;
}

/** A user Layout: an argv, a script path being a one-element argv. */
export type LayoutCommand = ReadonlyArray<string>;

const decodeStoredLayout = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** A Thread's stored Layout (`threads.layout`, a JSON argv), or undefined for none. */
export const decodeLayout = (stored: string | null): LayoutCommand | undefined =>
  stored === null ? undefined : decodeStoredLayout(stored);

/** @public Part of the `LayoutExecutor` port, so fakes can name it. */
export class LayoutFailed extends Schema.TaggedError<LayoutFailed>()("LayoutFailed", {
  detail: Schema.String,
}) {
  override get message(): string {
    return `The Layout failed: ${this.detail}`;
  }
}

/** A block to split beside another: `regent tui` opens Peek this way (#54). */
export interface SplitRequest {
  /** The Rex block to split, which keeps the focus. */
  readonly anchor: string;
  /** Run as is, with no shell. */
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly label: string;
}

export interface LayoutExecutor {
  /**
   * Runs the Layout to its exit. `layout`: the Thread's Role's or Project's Layout, or undefined
   * for the default.
   */
  readonly open: (
    request: LayoutRequest,
    layout: LayoutCommand | undefined,
  ) => Effect.Effect<void, LayoutFailed>;
  /** Focuses the Rex block an Attached Thread's TUI runs in. */
  readonly focus: (block: string) => Effect.Effect<void, LayoutFailed>;
  /** Opens a block to the right of `anchor`, leaving the focus on `anchor`. */
  readonly split: (request: SplitRequest) => Effect.Effect<void, LayoutFailed>;
}

const COMMAND_TIMEOUT_MS = 30_000;
const OUTPUT_TAIL_CHARS = 2_000;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSessions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      sessions: Schema.Array(Schema.Struct({ session_id: Schema.String, label: Schema.String })),
    }),
  ),
);
const decodeBlock = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      session_id: Schema.String,
      block: Schema.Struct({ window_id: Schema.String }),
    }),
  ),
);
const decodeWindow = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ window_id: Schema.String })),
);

const unexpectedJson = (command: string) => (error: { readonly message: string }) =>
  new LayoutFailed({ detail: `${command} printed unexpected JSON: ${error.message}` });

/** Runs a command to its exit, with optional stdin, and returns its stdout. */
const run = (command: string, args: ReadonlyArray<string>, input?: string) =>
  Effect.callback<string, LayoutFailed>((resume) => {
    let stdout = "";
    let stderr = "";
    const child = NodeChildProcess.spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: COMMAND_TIMEOUT_MS,
    });
    // Whole: `rex block inspect --json` prints its block's API, about 100 KB.
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-OUTPUT_TAIL_CHARS);
    });
    child.stdin.on("error", () => {});
    child.once("error", (error) =>
      resume(Effect.fail(new LayoutFailed({ detail: `${command}: ${error.message}` }))),
    );
    child.once("exit", (code, signal) => {
      if (code === 0) return resume(Effect.succeed(stdout));
      const how = signal !== null ? `was killed by ${signal}` : `exited with code ${code}`;
      const tail = stderr.trim();
      resume(
        Effect.fail(
          new LayoutFailed({
            detail: `${[command, ...args.slice(0, 3)].join(" ")} ${how}${tail === "" ? "" : `: ${tail}`}`,
          }),
        ),
      );
    });
    child.stdin.end(input ?? "");
    return Effect.sync(() => child.kill("SIGKILL"));
  });

export interface RexLayoutOptions {
  /** The `rex` command. Defaults to `rex` on PATH. */
  readonly rex?: string;
}

/** The production executor: the `rex` CLI, or the Thread's Layout command. */
export const makeRexLayout = (options: RexLayoutOptions = {}): LayoutExecutor => {
  const rex = options.rex ?? "rex";
  return {
    open: Effect.fn("RexLayout.open")(function* (request, layout) {
      if (layout !== undefined) {
        const json = yield* encodeJson(request).pipe(Effect.orDie);
        yield* run(layout[0]!, layout.slice(1), `${json}\n`);
        return;
      }
      const listed = yield* run(rex, ["ls", "--json"]);
      const sessions = yield* decodeSessions(listed).pipe(
        Effect.mapError(unexpectedJson("rex ls")),
      );
      const session = sessions.sessions.find(
        (session) => session.label === request.project.rexSession,
      );
      const label = request.thread.name;
      if (session === undefined) {
        yield* run(rex, [
          "new",
          request.project.rexSession,
          "--window",
          label,
          "-c",
          request.cwd,
          "--",
          ...request.command,
        ]);
        return;
      }
      // An Origin that is gone, or that Rex cannot place, leaves the tab at the end.
      const origin =
        request.origin === null
          ? undefined
          : yield* run(rex, [
              "block",
              "inspect",
              "-s",
              request.origin.block,
              request.origin.block,
              "--json",
            ]).pipe(
              Effect.flatMap((json) =>
                decodeBlock(json).pipe(Effect.mapError(unexpectedJson("rex block inspect"))),
              ),
              Effect.map((block) =>
                block.session_id === session.session_id ? block.block.window_id : undefined,
              ),
              Effect.catch((error) =>
                Effect.as(
                  Effect.logWarning(
                    `The default Layout could not place the Origin's tab: ${error.message}`,
                  ),
                  undefined,
                ),
              ),
            );
      const created = yield* run(rex, [
        "window",
        "new",
        "-s",
        request.project.rexSession,
        label,
        "-c",
        request.cwd,
        `--focus=${request.focus}`,
        "--json",
        "--",
        ...request.command,
      ]);
      if (origin === undefined) return;
      // The tab is open and running the command: a tab left at the end beats a failed Attach.
      yield* decodeWindow(created).pipe(
        Effect.mapError(unexpectedJson("rex window new")),
        Effect.flatMap((window) =>
          run(rex, [
            "window",
            "move",
            "-s",
            request.project.rexSession,
            window.window_id,
            "--after",
            origin,
          ]),
        ),
        Effect.catch((error) =>
          Effect.logWarning(`The default Layout left its tab at the end: ${error.detail}`),
        ),
      );
    }),
    // Scoped by the block itself: rex otherwise looks in the caller's own session.
    focus: (block) => run(rex, ["focus", "-s", block, block]).pipe(Effect.asVoid),
    split: (request) =>
      run(rex, [
        "split",
        "-s",
        request.anchor,
        "-b",
        request.anchor,
        "--split",
        "right",
        "--focus=false",
        "--label",
        request.label,
        "-c",
        request.cwd,
        "--",
        ...request.argv,
      ]).pipe(Effect.asVoid),
  };
};
