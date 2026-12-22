/**
 * The layout executor port, regent's one port onto Rex: how an attach opens the native TUI in
 * Rex, and how a second attach focuses it (#1, "attach / detach and the attached-run wrapper").
 * Tests swap in a fake that records the calls and plays `regent attach --here`.
 *
 * A layout is a command (ADR-0013): a role's or project's `layout`, an argv or a script path. It
 * gets the layout request as JSON on stdin and must start `command` in some Rex block, in `cwd`.
 * A layout may also be named (#782): `regent attach --layout <name>` or a role's `layout` names a
 * `[layouts]` command or a built-in, `tab` (the default) or `float`. Without one, the default layout opens a new Rex tab named after the Thread, right after the
 * origin's tab when the origin is in the project's Rex session (#159), otherwise at the end of the
 * project's session, creating the session if it does not exist. A Thread outside any project has
 * no session of its own: its tab goes right after the origin's, in the origin's session, or with
 * no origin Rex can place, at the end of the session `regent` (#241). The new tab takes focus only
 * when the request says to.
 *
 * A Rex app keeps the tab it shows and ignores the server's active window (#535), so a focused
 * tab or block is also shown with each app's own `session.select`, and so is the block a layout
 * command's focused attach starts its TUI in (#783): a command passes `--focus` alone. Rex reports only which sessions
 * an app is attached to, not what it shows.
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
import { type LoadedConfig, loadSettings, type Project } from "../config/Config.ts";
import { NO_PROJECT } from "../threads/vocabulary.ts";
import type { LayoutRequest } from "./operations.ts";
import { REX_UPGRADE_FIX, rexCliVersion, rexServerVersion, rexTooOld } from "./rexVersion.ts";

export type { LayoutRequest };

/**
 * The project a Thread's TUI opens for: null outside any project (ADR-0016), undefined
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

/**
 * The named layouts Regent has built in (#782): `tab` is the default layout, a new Rex tab named
 * after the Thread; `float` a large floating layer over the origin's window. A
 * `[layouts]` entry of the same name replaces one.
 */
const BUILTIN_LAYOUTS = ["tab", "float"] as const;
export type BuiltinLayout = (typeof BUILTIN_LAYOUTS)[number];

/** What the executor opens: a user command, `float`, or undefined for the default, `tab`. */
export type OpenLayout = LayoutCommand | "float" | undefined;

/** The `[layouts]` table, name to argv (`DaemonSettings.layouts`). */
export type NamedLayouts = Readonly<Record<string, LayoutCommand>>;

/** A named layout: a `[layouts]` command, or a built-in. */
export type NamedLayout =
  | { readonly name: string; readonly argv: LayoutCommand }
  | { readonly name: BuiltinLayout; readonly argv?: undefined };

const isBuiltin = (name: string): name is BuiltinLayout =>
  (BUILTIN_LAYOUTS as ReadonlyArray<string>).includes(name);

/** Every layout name: the built-ins, then the `[layouts]` table's in its order. */
export const layoutNames = (layouts: NamedLayouts): ReadonlyArray<string> => [
  ...BUILTIN_LAYOUTS,
  ...Object.keys(layouts).filter((name) => !isBuiltin(name)),
];

/** Every layout name as `config.toml` in `configDir` holds them now: the built-ins alone while it is invalid. */
export const layoutNamesIn = (configDir: string): ReadonlyArray<string> => {
  const settings = loadSettings(configDir);
  return layoutNames("problem" in settings ? {} : settings.layouts);
};

/** The layout a name names, a `[layouts]` entry before a built-in, or undefined for none. */
export const namedLayout = (name: string, layouts: NamedLayouts): NamedLayout | undefined => {
  const argv = Object.hasOwn(layouts, name) ? layouts[name] : undefined;
  if (argv !== undefined) return { name, argv };
  return isBuiltin(name) ? { name } : undefined;
};

/** Why a name names no layout, listing those that are. */
export const unknownLayout = (name: string, layouts: NamedLayouts): string =>
  `No layout is named "${name}". The layouts are ${layoutNames(layouts).join(", ")}; config.toml's [layouts] names more.`;

/**
 * Whether a `layout` as written names a layout rather than a script: a bare word, with no `/` and
 * no leading `~`, that names one.
 */
export const isLayoutName = (
  value: string | ReadonlyArray<string>,
  layouts: NamedLayouts,
): value is string =>
  typeof value === "string" &&
  !value.includes("/") &&
  !value.startsWith("~") &&
  namedLayout(value, layouts) !== undefined;

/** A Thread's own layout: its role's command, or the name of a layout, read at each attach. */
export type ThreadLayout = LayoutCommand | string;

const decodeStoredLayout = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
);

/**
 * A Thread's stored layout (`threads.layout`: a JSON argv, or a JSON string naming a layout), or
 * undefined for none.
 */
export const decodeLayout = (stored: string | null): ThreadLayout | undefined =>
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

/** Rex is older than regent needs (`./rexVersion.ts`, #755). Its message says how to upgrade. */
export class RexTooOld extends Schema.TaggedError<RexTooOld>()("RexTooOld", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface LayoutExecutor {
  /**
   * Runs the layout to its exit. `layout`: a layout command, `float` for a large floating layer
   * over the origin's window, or undefined for the default, a new tab.
   */
  readonly open: (request: LayoutRequest, layout: OpenLayout) => Effect.Effect<void, LayoutFailed>;
  /**
   * Focuses the Rex block an attached Thread's TUI runs in, and has the Rex apps attached to the
   * origin's session show it.
   */
  readonly focus: (block: string, origin?: string) => Effect.Effect<void, LayoutFailed>;
  /**
   * Has every connected Rex app show the tab of the block, as a focused attach through a layout
   * command needs (#783): the command moves only the Rex server's focus.
   */
  readonly show: (block: string) => Effect.Effect<void, LayoutFailed>;
  /**
   * Whether Rex has the block open: false once Rex finds no open block with its id. A person who
   * closes a tab in the Rex app can undo it for about a minute, and Rex keeps the tab's programs
   * running, out of every window, until then (`client.undo_close`); the block is not open from
   * the close on (#493). Fails when Rex cannot say, such as when no Rex server runs.
   */
  readonly blockOpen: (block: string) => Effect.Effect<boolean, LayoutFailed>;
  /**
   * Whether Rex has each block open, in one call however many there are, as `blockOpen` reads
   * one: an open block with the session that holds it, a closed one, or why Rex cannot say. Fails
   * only when Rex can say nothing of any of them.
   */
  readonly blocksOpen: (
    blocks: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, BlockState>, LayoutFailed>;
  /**
   * Follows Rex's events until the stream ends, calling `onChange` with the session of each event
   * that can close or move a block: a view change, or a window, block, or session closing. An
   * event is a hint to check the blocks again, never a close (#755). `onChange` takes the hint when
   * it is called, and returns a wait for it to be acted on, which a caller may run or drop: the Rex
   * stream drops it, and a test's fake runs it. It fails, saying why, when the stream ends or cannot start; that says nothing of
   * any block.
   */
  readonly watchBlocks: (
    onChange: (session: string) => Effect.Effect<void>,
  ) => Effect.Effect<never, LayoutFailed>;
  /**
   * Fails, saying why, when the Rex CLI or server is older than regent needs (`./rexVersion.ts`,
   * #755). A success is kept for the executor's life; a failure is checked again next time.
   */
  readonly supported: Effect.Effect<void, LayoutFailed | RexTooOld>;
}

/**
 * What Rex says of a block: open, in the session that holds it when Rex said which; closed; or
 * why it cannot say.
 */
export type BlockState =
  | { readonly open: true; readonly session?: string }
  | { readonly open: false }
  | { readonly failed: string };

/**
 * The events `watchBlocks` passes on. The rest, such as a client connecting, a terminal's process
 * changing, or a block's owner changing, cannot close a block, and a `rex` call of regent's own
 * makes them.
 */
const BLOCK_CHANGES: ReadonlySet<string> = new Set([
  "session_view_changed",
  "window_closed",
  "block_closed",
  "session_destroyed",
  "session_closed",
]);

/**
 * The session a `rex events --json` line names, when the event is one that can close or move a
 * block: `{"type":"session_event","payload":{"session_id":…,"event":{"type":…}}}`, or a server
 * event such as `{"type":"session_destroyed","payload":{"session_id":…}}`.
 */
const blockChangeOf = (line: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const event = parsed as {
    readonly type?: unknown;
    readonly payload?: {
      readonly session_id?: unknown;
      readonly event?: { readonly type?: unknown };
    };
  };
  const session = event.payload?.session_id;
  if (typeof session !== "string") return undefined;
  const type = event.type === "session_event" ? event.payload?.event?.type : event.type;
  return typeof type === "string" && BLOCK_CHANGES.has(type) ? session : undefined;
};

const decodeResolved = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      results: Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            query: Schema.String,
            status: Schema.String,
            reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
            target: Schema.optionalKey(
              Schema.NullOr(Schema.Struct({ session_id: Schema.optionalKey(Schema.String) })),
            ),
          }),
        ),
      ),
    }),
  ),
);

/** Where the default layout opens a Thread outside any project that has no origin to sit beside. */
export const NO_PROJECT_REX_SESSION = "regent";

const COMMAND_TIMEOUT_MS = 30_000;
/** How long `run` waits, after a command exits, for its output to close. */
const STDIO_DRAIN_MS = 1_000;
/** `rex` exits with this code, and says "not found", when no open block or session has a target. */
const REX_NOT_FOUND = 3;
/**
 * What `rex` says when no open block has `block`'s ID, whichever target it names first: Rex 1.0.1
 * prints `session target "<b>" not found: no open block has ID "<b>"` for `-s`, and `block target
 * "<b>" not found: session scope: no open block has ID "<b>"` for `-b`. Only this is a closed
 * block: an old Rex also exits 3, "not found", for a block ID it will not take as a session (#755).
 */
const noOpenBlock = (block: string) => `no open block has ID ${JSON.stringify(block)}`;
/** `rex` exits with this code when it cannot reach its server: none runs, or it went away. */
const REX_UNREACHABLE = 4;
/** How often `watchBlocks` passes on more of a burst of Rex events. */
const CHANGE_THROTTLE_MS = 250;
/** The `float` layout's layer, as `[x, y, w, h]` fractions of its window. */
const FLOAT_BOUNDS = [0.05, 0.05, 0.9, 0.9];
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

/**
 * Runs a command to its exit, with optional stdin, and returns its stdout. It settles once the
 * command's output has closed, not when it exits: Node can emit `exit` before it has read the last
 * of stdout, and the cut JSON read as an origin Rex cannot place (#811). A process the command
 * started can keep its output open, so the wait after `exit` is bounded by STDIO_DRAIN_MS.
 */
const runProcess = (
  command: string,
  args: ReadonlyArray<string>,
  input?: string,
  host?: RexLayoutOptions["host"],
) =>
  Effect.callback<string, LayoutFailed>((resume) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const child = NodeChildProcess.spawn(command, args, {
      ...host,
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
    const finish = (result: Effect.Effect<string, LayoutFailed>) => {
      if (settled) return;
      settled = true;
      clearTimeout(drain);
      resume(result);
    };
    child.once("error", (error: NodeJS.ErrnoException) =>
      finish(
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
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) return finish(Effect.succeed(stdout));
      const how = signal !== null ? `was killed by ${signal}` : `exited with code ${code}`;
      const tail = stderr.trim();
      finish(
        Effect.fail(
          new LayoutFailed({
            detail: `${[command, ...args.slice(0, 3)].join(" ")} ${how}${tail === "" ? "" : `: ${tail}`}`,
            ...(code === null ? {} : { code }),
          }),
        ),
      );
    };
    child.once("close", settle);
    child.once("exit", (code, signal) => {
      // @effect-diagnostics-next-line globalTimers:off -- Wall-clock, like the child it waits on, and cleared on settle or interrupt.
      drain = setTimeout(() => settle(code, signal), STDIO_DRAIN_MS);
    });
    child.stdin.end(input ?? "");
    return Effect.sync(() => {
      clearTimeout(drain);
      child.kill("SIGKILL");
    });
  });

/**
 * Follows `rex events --json` until it ends, passing each block change's session to `onChange`.
 * The stream's end is a failure: Rex exits non-zero when its server goes away, and an end is a loss
 * of the stream whatever its code. An interrupt kills the process it started, by the handle its
 * spawn returned.
 */
const followEvents = (command: string, onChange: (session: string) => Effect.Effect<void>) =>
  Effect.callback<never, LayoutFailed>((resume) => {
    let pending = "";
    let stderr = "";
    let settled = false;
    // A burst of events, such as a close's or a person switching tabs, is passed on at once and
    // then at most once per CHANGE_THROTTLE_MS, each session once: each pass costs regent a `rex`
    // call.
    const held = new Set<string>();
    let throttle: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      throttle = undefined;
      if (held.size === 0 || settled) return;
      const sessions = [...held];
      held.clear();
      // The wait each call returns is dropped: the stream reads on whatever the watch does.
      for (const session of sessions) void onChange(session);
      // @effect-diagnostics-next-line globalTimers:off -- Wall-clock, like the events it paces, and cleared on settle or interrupt.
      throttle = setTimeout(flush, CHANGE_THROTTLE_MS);
    };
    const changed = (session: string) => {
      held.add(session);
      if (throttle === undefined) flush();
    };
    const child = NodeChildProcess.spawn(command, ["events", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      pending += text;
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const session = blockChangeOf(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (session !== undefined) changed(session);
        newline = pending.indexOf("\n");
      }
      // A line no event is this long: drop it rather than hold it.
      if (pending.length > STDOUT_MAX_CHARS) pending = "";
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-OUTPUT_TAIL_CHARS);
    });
    const finish = (detail: string, notRun?: true) => {
      if (settled) return;
      settled = true;
      clearTimeout(throttle);
      // What the throttle held is passed on: the stream's end does not take it back.
      for (const session of held) void onChange(session);
      held.clear();
      resume(Effect.fail(new LayoutFailed({ detail, ...(notRun ? { notRun } : {}) })));
    };
    child.once("error", (error: NodeJS.ErrnoException) =>
      finish(
        error.code === "ENOENT"
          ? command.includes("/")
            ? `${command} does not exist`
            : `${command} is not on PATH. Run \`regent doctor\``
          : `${command}: ${error.message}`,
        true,
      ),
    );
    child.once("close", (code, signal) => {
      const how = signal !== null ? `was killed by ${signal}` : `exited with code ${code}`;
      const tail = stderr.trim();
      finish(`${command} events ${how}${tail === "" ? "" : `: ${tail}`}`);
    });
    return Effect.sync(() => {
      settled = true;
      clearTimeout(throttle);
      child.kill("SIGKILL");
    });
  });

export interface RexLayoutOptions {
  /** A CLI subprocess runs in the calling shell, including when a Worker hosts it. */
  readonly host?: { readonly cwd: string; readonly env: NodeJS.ProcessEnv };
  /** The `rex` command. Defaults to `rex` on PATH. */
  readonly rex?: string;
  /**
   * Whether a focused tab or block is shown in the person's Rex apps too. Defaults to false: the
   * Daemon sets it, and a test Daemon does not, so a test never moves the app its runner looks at.
   */
  readonly apps?: boolean;
}

/** Runs a user layout command with `request` as one line of JSON on stdin. */
const runCommand = (command: LayoutCommand, request: LayoutRequest) =>
  encodeJson(request).pipe(
    Effect.orDie,
    Effect.flatMap((json) => runProcess(command[0]!, command.slice(1), `${json}\n`)),
    Effect.asVoid,
  );

/** The production executor: the `rex` CLI, or the Thread's layout command. */
export const makeRexLayout = (options: RexLayoutOptions = {}): LayoutExecutor => {
  const rex = options.rex ?? "rex";
  const run = (command: string, args: ReadonlyArray<string>, input?: string) =>
    runProcess(command, args, input, options.host);
  const apps = options.apps ?? false;
  let supported = false;
  /**
   * The CLI's and the server's versions against regent's floor. A server it cannot read passes, and
   * so does a missing `rex`, which a layout that needs it reports itself; only a pass on both
   * versions is kept.
   */
  const checkSupported = Effect.gen(function* () {
    const version = yield* run(rex, ["version"]).pipe(
      Effect.catchIf(
        (error) => error.notRun === true,
        () => Effect.undefined,
      ),
    );
    if (version === undefined) return false;
    const cli = rexCliVersion(version);
    const server = yield* run(rex, ["server", "status", "--json"]).pipe(
      Effect.map(rexServerVersion),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(`Could not read the Rex server's version: ${error.detail}`),
          undefined,
        ),
      ),
    );
    const old = rexTooOld({ cli, server });
    if (old !== undefined) {
      return yield* new RexTooOld({ detail: `${old} ${REX_UPGRADE_FIX}` });
    }
    return cli !== undefined && server !== undefined;
  });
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
  /** Has the apps attached to the origin's session, or with none every app, show the window. */
  const show = Effect.fn("RexLayout.show")(function* (
    session: string,
    window: string,
    originSession: string | undefined,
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
    const targetApps = listed.clients.filter(
      (client) =>
        client.info?.kind === "app" &&
        client.connection_state !== "lost" &&
        (originSession === undefined || (client.session_ids ?? []).includes(originSession)),
    );
    yield* Effect.forEach(
      targetApps,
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
   * Has the apps attached to the origin's session, or with no origin every app, show the block's
   * tab. A block Rex cannot place is logged, not failed; an origin it cannot place shows the block
   * in every app.
   */
  const showBlock = Effect.fn("RexLayout.showBlock")(function* (
    block: string,
    origin: string | undefined,
  ) {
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
    // An origin Rex cannot place only widens which apps show it.
    const originSession =
      origin === undefined
        ? undefined
        : (yield* placeOf(origin).pipe(Effect.orElseSucceed(() => undefined)))?.session_id;
    yield* show(place.session_id, place.block.window_id, originSession);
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
    originSession: string | undefined,
  ) =>
    newTab(request, sessionId, after).pipe(
      Effect.flatMap((window) =>
        request.focus && window !== undefined
          ? show(sessionId, window, originSession)
          : Effect.void,
      ),
    );
  /** Whether this Rex has answered `target.resolve`, so a failure of it is not its age. */
  let resolves = false;
  /** Whether this Rex, up, refused `target.resolve`: an old one, asked about each block instead. */
  let resolveRefused = false;
  // `block ls`, not `block inspect`: it is small, and scoping by the block finds it or fails.
  const blockOpenOne = (block: string) =>
    run(rex, ["block", "ls", "-s", block, "--json"]).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.code === REX_NOT_FOUND && error.detail.includes(noOpenBlock(block)),
        () => Effect.succeed(false),
      ),
    );
  return {
    open: Effect.fn("RexLayout.open")(function* (request, layout) {
      if (layout === "float") {
        if (request.origin === null) {
          return yield* new LayoutFailed({
            detail:
              "The float layout floats over the Rex block the attach was asked from, and this attach names none. Attach from a Rex terminal, or pass --rex-block.",
          });
        }
        // Rex closes the layer when the command exits.
        const origin = request.origin.block;
        const place = yield* placeOf(origin);
        const input = yield* encodeJson({
          window_id: place.block.window_id,
          bounds: FLOAT_BOUNDS,
          layout: {
            block: {
              flavor: "com.superlogical.terminal.shell",
              label: request.thread.name,
              options: { command: request.command, cwd: request.cwd, shell: "none" },
            },
          },
          focus: request.focus,
        }).pipe(Effect.orDie);
        yield* run(rex, ["api", "call", "-s", origin, "session.new_layer", "-"], input);
        return;
      }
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
      yield* showBlock(block, origin);
    }),
    show: (block) => showBlock(block, undefined),
    blockOpen: blockOpenOne,
    blocksOpen: (blocks) => {
      const one = (block: string): Effect.Effect<BlockState> =>
        blockOpenOne(block).pipe(
          Effect.map((open): BlockState => (open ? { open: true } : { open: false })),
          Effect.catch((error) => Effect.succeed<BlockState>({ failed: error.detail })),
        );
      // A Rex whose `target.resolve` regent cannot use is asked about each block, as before.
      const each = () =>
        Effect.forEach(blocks, (block) =>
          Effect.map(one(block), (state) => [block, state] as const),
        ).pipe(
          Effect.flatMap((states) => {
            const failed = states.flatMap(([, state]) => ("failed" in state ? [state.failed] : []));
            return failed.length === states.length
              ? Effect.fail(new LayoutFailed({ detail: failed[0]! }))
              : Effect.succeed(new Map(states));
          }),
        );
      if (blocks.length === 0) return Effect.succeed(new Map());
      if (resolveRefused) {
        return each();
      }
      return encodeJson({ kinds: ["session"], queries: blocks }).pipe(
        Effect.orDie,
        Effect.flatMap((input) => run(rex, ["api", "call", "target.resolve", "-"], input)),
        Effect.flatMap((json) =>
          decodeResolved(json).pipe(Effect.mapError(unexpectedJson("rex api call target.resolve"))),
        ),
        Effect.map((resolved) => {
          const byQuery = new Map((resolved.results ?? []).map((result) => [result.query, result]));
          return new Map(
            blocks.map((block): readonly [string, BlockState] => {
              const result = byQuery.get(block);
              const session = result?.target?.session_id;
              if (result?.status === "resolved" && session !== undefined) {
                return [block, { open: true, session }];
              }
              // Only Rex's word that no open block has the ID is a close, as for `blockOpen`.
              const reason = result?.reason ?? "";
              if (result?.status === "not_found" && reason.includes(noOpenBlock(block))) {
                return [block, { open: false }];
              }
              return [
                block,
                {
                  failed: `rex api call target.resolve said ${result?.status ?? "nothing"} for ${block}${reason === "" ? "" : `: ${reason}`}`,
                },
              ];
            }),
          );
        }),
        Effect.tap(() =>
          Effect.sync(() => {
            resolves = true;
          }),
        ),
        // Only a Rex that has never resolved them, and that is up, is asked about each block.
        Effect.catchIf(
          (error) => !resolves && error.notRun !== true && error.code !== REX_UNREACHABLE,
          () => {
            // Rex is up and refused it: it is too old to resolve, so it is asked about each from now on.
            resolveRefused = true;
            return each();
          },
        ),
      );
    },
    watchBlocks: (onChange) => followEvents(rex, onChange),
    supported: Effect.suspend(() => (supported ? Effect.succeed(true) : checkSupported)).pipe(
      Effect.tap((verified) =>
        Effect.sync(() => {
          if (verified === true) supported = true;
        }),
      ),
      Effect.asVoid,
    ),
  };
};
