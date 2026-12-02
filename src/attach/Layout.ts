/**
 * The Layout executor port, regent's one port onto Rex: how an Attach opens the native TUI in
 * Rex, how a second Attach focuses it (#1, "Attach / Detach and the attached-run wrapper"), and
 * how `regent tui` opens Peek (#164). Tests swap in a fake that records the calls and plays
 * `regent attach --here`.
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

/**
 * What `config.toml`'s `peek_layout` gets on stdin when `v` in `regent tui` opens Peek (#164): the
 * Layout request's contract, for `regent peek`. Fields may be added.
 */
export interface PeekRequest {
  readonly version: 1;
  readonly thread: { readonly id: string; readonly name: string };
  readonly project: { readonly name: string; readonly root: string; readonly rexSession: string };
  readonly cwd: string;
  /** The TUI's own Rex block, or null outside Rex. */
  readonly origin: { readonly block: string } | null;
  /** `regent peek <id>`, with absolute paths, to run as is, with no shell. */
  readonly command: ReadonlyArray<string>;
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
  /**
   * Opens Peek: runs `peekLayout` to its exit, or, without one, starts `command` in a large
   * floating layer over the Origin's window, which Rex closes when Peek exits.
   */
  readonly peek: (
    request: PeekRequest,
    peekLayout: LayoutCommand | undefined,
  ) => Effect.Effect<void, LayoutFailed>;
}

const COMMAND_TIMEOUT_MS = 30_000;
/** Peek's floating layer, as `[x, y, w, h]` fractions of its window. */
const PEEK_BOUNDS = [0.05, 0.05, 0.9, 0.9];
const OUTPUT_TAIL_CHARS = 2_000;
/** `rex block inspect --json` prints its block's API, about 100 KB. */
const STDOUT_MAX_CHARS = 1_000_000;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSessions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      sessions: Schema.Array(Schema.Struct({ session_id: Schema.String, label: Schema.String })),
    }),
  ),
);
const decodeBlockPlace = Schema.decodeUnknownEffect(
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
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (stdout.length < STDOUT_MAX_CHARS) stdout += text;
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

/** Runs a user Layout command with `request` as one line of JSON on stdin. */
const runCommand = (command: LayoutCommand, request: LayoutRequest | PeekRequest) =>
  encodeJson(request).pipe(
    Effect.orDie,
    Effect.flatMap((json) => run(command[0]!, command.slice(1), `${json}\n`)),
    Effect.asVoid,
  );

/** The production executor: the `rex` CLI, or the Thread's Layout command. */
export const makeRexLayout = (options: RexLayoutOptions = {}): LayoutExecutor => {
  const rex = options.rex ?? "rex";
  /** The session and window of a block. Scoped by the block itself, as `focus` is. */
  const placeOf = (block: string) =>
    run(rex, ["block", "inspect", "-s", block, block, "--json"]).pipe(
      Effect.flatMap((json) =>
        decodeBlockPlace(json).pipe(Effect.mapError(unexpectedJson("rex block inspect"))),
      ),
    );
  /**
   * The window of the Origin's tab, when the Origin is in the session `sessionId`. An Origin that
   * is gone, or that Rex cannot place, gives none: the tab goes at the end.
   */
  const originWindow = (block: string, sessionId: string) =>
    placeOf(block).pipe(
      Effect.map((place) => (place.session_id === sessionId ? place.block.window_id : undefined)),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(`The default Layout could not place the Origin's tab: ${error.detail}`),
          undefined,
        ),
      ),
    );
  return {
    open: Effect.fn("RexLayout.open")(function* (request, layout) {
      if (layout !== undefined) return yield* runCommand(layout, request);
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
      const after =
        request.origin === null
          ? undefined
          : yield* originWindow(request.origin.block, session.session_id);
      const created = yield* run(rex, [
        "window",
        "new",
        "-s",
        session.session_id,
        label,
        "-c",
        request.cwd,
        `--focus=${request.focus}`,
        "--json",
        "--",
        ...request.command,
      ]);
      if (after === undefined) return;
      // The tab is open and running the command: a tab left at the end beats a failed Attach.
      yield* decodeWindow(created).pipe(
        Effect.mapError(unexpectedJson("rex window new")),
        Effect.flatMap((window) =>
          run(rex, [
            "window",
            "move",
            "-s",
            session.session_id,
            window.window_id,
            "--after",
            after,
          ]),
        ),
        Effect.catch((error) =>
          Effect.logWarning(`The default Layout left its tab at the end: ${error.detail}`),
        ),
      );
    }),
    // Scoped by the block itself: rex otherwise looks in the caller's own session.
    focus: (block) => run(rex, ["focus", "-s", block, block]).pipe(Effect.asVoid),
    peek: Effect.fn("RexLayout.peek")(function* (request, peekLayout) {
      if (peekLayout !== undefined) return yield* runCommand(peekLayout, request);
      if (request.origin === null) {
        return yield* new LayoutFailed({ detail: "Peek has no Rex block to float over." });
      }
      const { block } = request.origin;
      const place = yield* placeOf(block);
      const input = yield* encodeJson({
        window_id: place.block.window_id,
        bounds: PEEK_BOUNDS,
        layout: {
          block: {
            flavor: "com.superlogical.terminal.shell",
            label: `peek ${request.thread.name}`,
            options: { command: request.command, cwd: request.cwd, shell: "none" },
          },
        },
        focus: true,
      }).pipe(Effect.orDie);
      yield* run(rex, ["api", "call", "-s", block, "session.new_layer", "-"], input);
    }),
  };
};
