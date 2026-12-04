/**
 * The layout executor port, regent's one port onto Rex: how an attach opens the native TUI in
 * Rex, how a second attach focuses it (#1, "attach / detach and the attached-run wrapper"), and
 * how `regent tui` opens peek (#164). Tests swap in a fake that records the calls and plays
 * `regent attach --here`.
 *
 * A layout is a command (ADR-0013): a role's or project's `layout`, an argv or a script path. It
 * gets the layout request as JSON on stdin and must start `command` in some Rex block, in `cwd`.
 * Without one, the default layout opens a new Rex tab named after the Thread, right after the
 * origin's tab when the origin is in the project's Rex session (#159), otherwise at the end of the
 * project's session, creating the session if it does not exist. A Thread outside any project has
 * no session of its own: its tab goes right after the origin's, in the origin's session, or with
 * no origin Rex can place, at the end of the session `regent` (#241). The new tab takes focus only
 * when the request says to.
 *
 * Focus in Rex has two parts (#535). The server keeps each session's active window, which `rex
 * window new --focus` and `rex focus` set; a Rex app keeps the tab it shows, and sets the server's
 * active window back to it. So a focused tab, and a focused block, are also shown in the person's
 * Rex apps, with each app's own `session.select` action: the apps attached to the origin's session,
 * or with no origin Rex can place, every app (Rex reports which sessions an app is attached to,
 * not which tab it shows). Only the Daemon's executor does this (`apps`); a test Daemon's, and
 * every other, leaves the apps alone.
 *
 * t3code has no TUI handoff and no terminal multiplexer (ADR-0003); its counterpart of the
 * origin is the `panelRef` a subagent opens beside. Deviation from #1: the request carries no
 * `env` and no credential. `command` is `regent attach <id> --here`, which makes its own token
 * and sends it to the daemon over the socket, so the launch token never appears in a command
 * line, a script's input, or a Rex block's env.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs short-lived `rex` and layout command children with stdin input, as the notify port does.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { LoadedConfig, Project } from "../config/Config.ts";
import { NO_PROJECT } from "../threads/vocabulary.ts";
import type { LayoutRequest } from "./operations.ts";

export type { LayoutRequest };

/**
 * The project a Thread's TUI or peek opens for: null outside any project (ADR-0016), undefined
 * when the Thread's project is not declared now.
 */
export const projectFor = (
  config: Pick<LoadedConfig, "projects">,
  name: string,
): Project | null | undefined =>
  name === NO_PROJECT ? null : config.projects.find((project) => project.name === name);

/** The request's `project`. */
export const requestProject = (project: Project | null): LayoutRequest["project"] =>
  project === null
    ? null
    : { name: project.name, root: project.root, rexSession: project.rexSession };

/** A user layout: an argv, a script path being a one-element argv. */
export type LayoutCommand = ReadonlyArray<string>;

const decodeStoredLayout = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** A Thread's stored layout (`threads.layout`, a JSON argv), or undefined for none. */
export const decodeLayout = (stored: string | null): LayoutCommand | undefined =>
  stored === null ? undefined : decodeStoredLayout(stored);

/** @public Part of the `LayoutExecutor` port, so fakes can name it. */
export class LayoutFailed extends Schema.TaggedError<LayoutFailed>()("LayoutFailed", {
  detail: Schema.String,
  /** The command's exit code, when it exited with one. */
  code: Schema.optionalKey(Schema.Number),
  /** The command could not be run: it is not on PATH, or not there at all (#534). */
  notRun: Schema.optionalKey(Schema.Boolean),
}) {
  override get message(): string {
    return `The layout failed: ${this.detail}`;
  }
}

/**
 * What `config.toml`'s `peek_layout` gets on stdin when `v` in `regent tui` opens peek (#164): the
 * layout request's contract, for `regent peek`. Fields may be added.
 */
export interface PeekRequest extends Pick<
  LayoutRequest,
  "version" | "thread" | "project" | "cwd" | "origin"
> {
  /** `regent peek <id>`, with absolute paths, to run as is, with no shell. */
  readonly command: ReadonlyArray<string>;
}

export interface LayoutExecutor {
  /**
   * Runs the layout to its exit. `layout`: the Thread's role's or project's layout, or undefined
   * for the default.
   */
  readonly open: (
    request: LayoutRequest,
    layout: LayoutCommand | undefined,
  ) => Effect.Effect<void, LayoutFailed>;
  /**
   * Focuses the Rex block an attached Thread's TUI runs in, and has the Rex apps attached to the
   * origin's session show it.
   */
  readonly focus: (block: string, origin?: string) => Effect.Effect<void, LayoutFailed>;
  /**
   * Whether Rex has the block open: false once Rex finds no open block with its id. A person who
   * closes a tab in the Rex app can undo it for about a minute, and Rex keeps the tab's programs
   * running, out of every window, until then (`client.undo_close`); the block is not open from
   * the close on (#493). Fails when Rex cannot say, such as when no Rex server runs.
   */
  readonly blockOpen: (block: string) => Effect.Effect<boolean, LayoutFailed>;
  /**
   * Opens peek: runs `peekLayout` to its exit, or, without one, starts `command` in a large
   * floating layer over the origin's window, which Rex closes when peek exits.
   */
  readonly peek: (
    request: PeekRequest,
    peekLayout: LayoutCommand | undefined,
  ) => Effect.Effect<void, LayoutFailed>;
}

/** Where the default layout opens a Thread outside any project that has no origin to sit beside. */
export const NO_PROJECT_REX_SESSION = "regent";

const COMMAND_TIMEOUT_MS = 30_000;
/** `rex` exits with this code, and says "not found", when no open block or session has a target. */
const REX_NOT_FOUND = 3;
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
const decodeNewSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      session_id: Schema.String,
      initial_windows: Schema.Array(Schema.Struct({ window_id: Schema.String })),
    }),
  ),
);
const decodeClients = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      clients: Schema.Array(
        Schema.Struct({
          client_id: Schema.String,
          info: Schema.optionalKey(Schema.Struct({ kind: Schema.optionalKey(Schema.String) })),
          session_ids: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
          connection_state: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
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
    child.once("error", (error: NodeJS.ErrnoException) =>
      resume(
        Effect.fail(
          error.code === "ENOENT"
            ? new LayoutFailed({
                detail: command.includes("/")
                  ? `${command} does not exist`
                  : `${command} is not on PATH. Run \`regent doctor\``,
                notRun: true,
              })
            : new LayoutFailed({ detail: `${command}: ${error.message}`, notRun: true }),
        ),
      ),
    );
    child.once("exit", (code, signal) => {
      if (code === 0) return resume(Effect.succeed(stdout));
      const how = signal !== null ? `was killed by ${signal}` : `exited with code ${code}`;
      const tail = stderr.trim();
      resume(
        Effect.fail(
          new LayoutFailed({
            detail: `${[command, ...args.slice(0, 3)].join(" ")} ${how}${tail === "" ? "" : `: ${tail}`}`,
            ...(code === null ? {} : { code }),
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
  /**
   * Whether a focused tab or block is shown in the person's Rex apps too. Defaults to false: the
   * Daemon sets it, and a test Daemon does not, so a test never moves the app its runner looks at.
   */
  readonly apps?: boolean;
}

/** Runs a user layout command with `request` as one line of JSON on stdin. */
const runCommand = (command: LayoutCommand, request: LayoutRequest | PeekRequest) =>
  encodeJson(request).pipe(
    Effect.orDie,
    Effect.flatMap((json) => run(command[0]!, command.slice(1), `${json}\n`)),
    Effect.asVoid,
  );

/** The production executor: the `rex` CLI, or the Thread's layout command. */
export const makeRexLayout = (options: RexLayoutOptions = {}): LayoutExecutor => {
  const rex = options.rex ?? "rex";
  const apps = options.apps ?? false;
  /** The session and window of a block. Scoped by the block itself, as `focus` is. */
  const placeOf = (block: string) =>
    run(rex, ["block", "inspect", "-s", block, block, "--json"]).pipe(
      Effect.flatMap((json) =>
        decodeBlockPlace(json).pipe(Effect.mapError(unexpectedJson("rex block inspect"))),
      ),
    );
  /**
   * Where the origin is. An origin that is gone, or that Rex cannot place, gives none; a `rex`
   * that cannot run fails the layout, as its next call would.
   */
  const originPlace = (block: string) =>
    placeOf(block).pipe(
      Effect.catchIf(
        (error) => error.notRun !== true,
        (error) =>
          Effect.as(
            Effect.logWarning(
              `The default layout could not place the origin's tab: ${error.detail}`,
            ),
            undefined,
          ),
      ),
    );
  /**
   * Has each Rex app show `window` of `session`: the apps attached to `viewing`, the session the
   * person asked from, or every app when there is none. A tab or block that is open but not shown
   * beats a failed attach, so this only warns.
   */
  const show = Effect.fn("RexLayout.show")(function* (
    session: string,
    window: string,
    viewing: string | undefined,
  ) {
    if (!apps) return;
    const listed = yield* run(rex, ["client", "ls", "--json"]).pipe(
      Effect.flatMap((json) =>
        decodeClients(json).pipe(Effect.mapError(unexpectedJson("rex client ls"))),
      ),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(`Rex's apps could not be asked to show the tab: ${error.detail}`),
          undefined,
        ),
      ),
    );
    if (listed === undefined) return;
    const shown = listed.clients.filter(
      (client) =>
        client.info?.kind === "app" &&
        client.connection_state !== "lost" &&
        (viewing === undefined || (client.session_ids ?? []).includes(viewing)),
    );
    yield* Effect.forEach(
      shown,
      (client) =>
        run(rex, [
          "-C",
          client.client_id,
          "do",
          "session.select",
          `session_id=${session}`,
          `window_id=${window}`,
        ]).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`A Rex app could not show the tab: ${error.detail}`),
          ),
        ),
      { discard: true },
    );
  });
  /**
   * Opens the tab in the session, right after the window `after` when there is one. Returns the
   * new window, or undefined when Rex printed none the layout can read.
   */
  const newTab = Effect.fn("RexLayout.newTab")(function* (
    request: LayoutRequest,
    sessionId: string,
    after: string | undefined,
  ) {
    const created = yield* run(rex, [
      "window",
      "new",
      "-s",
      sessionId,
      request.thread.name,
      "-c",
      request.cwd,
      `--focus=${request.focus}`,
      "--json",
      "--",
      ...request.command,
    ]);
    // The tab is open and running the command: a tab left at the end beats a failed attach.
    const window = yield* decodeWindow(created).pipe(
      Effect.map((window) => window.window_id),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(
            `The default layout cannot place or show its tab: ${unexpectedJson("rex window new")(error).detail}`,
          ),
          undefined,
        ),
      ),
    );
    if (window === undefined || after === undefined) return window;
    yield* run(rex, ["window", "move", "-s", sessionId, window, "--after", after]).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`The default layout left its tab at the end: ${error.detail}`),
      ),
    );
    return window;
  });
  /** Opens the tab, and shows it in the Rex apps when the request asks for focus. */
  const openTab = (
    request: LayoutRequest,
    sessionId: string,
    after: string | undefined,
    viewing: string | undefined,
  ) =>
    newTab(request, sessionId, after).pipe(
      Effect.flatMap((window) =>
        request.focus && window !== undefined ? show(sessionId, window, viewing) : Effect.void,
      ),
    );
  return {
    open: Effect.fn("RexLayout.open")(function* (request, layout) {
      if (layout !== undefined) return yield* runCommand(layout, request);
      const place = request.origin === null ? undefined : yield* originPlace(request.origin.block);
      // Outside any project, the origin's own session holds the tab.
      if (request.project === null && place !== undefined) {
        return yield* openTab(request, place.session_id, place.block.window_id, place.session_id);
      }
      const label = request.project?.rexSession ?? NO_PROJECT_REX_SESSION;
      const listed = yield* run(rex, ["ls", "--json"]);
      const sessions = yield* decodeSessions(listed).pipe(
        Effect.mapError(unexpectedJson("rex ls")),
      );
      const session = sessions.sessions.find((session) => session.label === label);
      if (session === undefined) {
        const created = yield* run(rex, [
          "new",
          label,
          "--window",
          request.thread.name,
          "-c",
          request.cwd,
          "--json",
          "--",
          ...request.command,
        ]);
        if (!request.focus) return;
        // The session is open and running the command: an unread reply only leaves it unshown.
        const opened = yield* decodeNewSession(created).pipe(
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning(
                `The default layout cannot show its tab: ${unexpectedJson("rex new")(error).detail}`,
              ),
              undefined,
            ),
          ),
        );
        const window = opened?.initial_windows[0]?.window_id;
        if (opened === undefined || window === undefined) return;
        return yield* show(opened.session_id, window, place?.session_id);
      }
      const after = place?.session_id === session.session_id ? place.block.window_id : undefined;
      yield* openTab(request, session.session_id, after, place?.session_id);
    }),
    focus: Effect.fn("RexLayout.focus")(function* (block, origin) {
      // Scoped by the block itself: rex otherwise looks in the caller's own session.
      yield* run(rex, ["focus", "-s", block, block]);
      if (!apps) return;
      const place = yield* placeOf(block).pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning(`Rex's apps could not be asked to show the block: ${error.detail}`),
            undefined,
          ),
        ),
      );
      if (place === undefined) return;
      const viewing = origin === undefined ? undefined : (yield* originPlace(origin))?.session_id;
      yield* show(place.session_id, place.block.window_id, viewing);
    }),
    // `block ls`, not `block inspect`: it is small, and scoping by the block finds it or fails.
    blockOpen: (block) =>
      run(rex, ["block", "ls", "-s", block, "--json"]).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.code === REX_NOT_FOUND && /not found/.test(error.detail),
          () => Effect.succeed(false),
        ),
      ),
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
