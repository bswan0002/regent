/**
 * The Claude band (#491): in a Claude session Regent launched, the Thread's live descendants above
 * the prompt, one line each, as Claude Code lists its own subagents. A click attaches one.
 *
 * A Claude Code mod (a hooks module), the one part of the plugin a Claude Code without mod
 * support skips: it reads `hooks.json`'s `hooks` and ignores `modules`. The plugin's command hooks
 * and channel server do the adapter's work; this is Claude-only UI on Regent's primitives.
 *
 * - Which Thread: the session's `REGENT_THREAD`. A session Regent did not launch draws nothing,
 *   and a headless one (`REGENT_HEADLESS`) starts nothing.
 * - Live data: one child process for the session, `regent list --watch --json --descendants-of`,
 *   which prints the list when it starts and again each time it changes. It runs this Regent's
 *   CLI (`REGENT_CLI`) on the Daemon's Node (`REGENT_NODE`), as the channel launcher runs the
 *   channel server, since a `regent` on PATH may be another or none.
 * - Live descendants only (#512, #514): the list keeps an archived Thread that holds an attention
 *   item, such as a kept workspace, and the band drops it, as Claude Code's own list drops a
 *   finished subagent. `regent tui` is where such a Thread waits on the user. The list already
 *   leaves settled Threads out, and the band drops any that reach it too; a Message that wakes one
 *   unsettles it, and the next list shows it again.
 * - A click runs `regent attach <child> --focus` as the agent: the session's Claude variables
 *   (`$.process.hookEnv`) prove which Thread it is, as in the agent's own shell. Agent attach
 *   reaches only the agent's descendants, while it is attached, from its own block.
 * - Each row shows the child's attach (#500): a dot before an attached child's name, and the
 *   attach's word after its turn state. A click on a child whose attach is under way only says so.
 *
 * Prior art: `regent tui` draws the same rows (`src/tui/App.ts`); t3code has no counterpart in a
 * harness's own TUI.
 */
import type { Register } from "claude-code";

/** What the band reads of one Thread in `regent list --json`. */
interface Listed {
  readonly id: string;
  readonly name: string;
  readonly harness: string;
  readonly parent: string | null;
  readonly turnState: string;
  readonly attentionCount: number;
  readonly servedRequest: { readonly firstLine: string; readonly openedAt: string } | null;
  /** Absent from a Daemon from before #500, which the band reads as headless. */
  readonly attach?: { readonly status: AttachStatus; readonly block: string | null } | null;
  readonly archivedAt: string | null;
  /** Absent from a Daemon from before #511, which the band reads as not settled. */
  readonly settledAt?: string | null;
}

type AttachStatus = "handoff" | "opening" | "running" | "closing";

interface Row {
  readonly thread: Listed;
  readonly depth: number;
}

/** The most rows drawn; the rest are counted on a `+N more` line. */
const MAX_ROWS = 6;
/** How often the ages are drawn again while there are rows. */
const AGE_EVERY_MS = 30_000;
/** How long to wait before starting the watch again after it ends, doubling up to the cap. */
const RESTART_FIRST_MS = 2_000;
const RESTART_CAP_MS = 60_000;

const STATE_COLORS: Readonly<Record<string, string>> = {
  working: "green",
  waiting: "cyan",
  "cut-off": "yellow",
  "blocked-on-approval": "red",
  idle: "gray",
};

/** The descendants depth first, each child under its parent, in the list's order. */
const treeRows = (threads: ReadonlyArray<Listed>): ReadonlyArray<Row> => {
  const ids = new Set(threads.map((thread) => thread.id));
  const children = new Map<string | null, Array<Listed>>();
  for (const thread of threads) {
    const parent = thread.parent !== null && ids.has(thread.parent) ? thread.parent : null;
    children.set(parent, [...(children.get(parent) ?? []), thread]);
  }
  const rows: Array<Row> = [];
  const visit = (parent: string | null, depth: number) => {
    for (const thread of children.get(parent) ?? []) {
      rows.push({ thread, depth });
      visit(thread.id, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
};

/** How long ago an ISO time was, as `regent tui` shows it: `45s`, `12m`, `3h`, or `2d`. */
const ageOf = (iso: string, nowMs: number): string => {
  const seconds = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
};

/** `text` cut to `room` characters, with an ellipsis when cut. */
const cut = (text: string, room: number) =>
  text.length <= room ? text : room <= 1 ? "" : `${text.slice(0, room - 1).trimEnd()}…`;

const ATTACHED_DOT = "● ";

const ATTACH_WORDS: Readonly<Record<AttachStatus, string>> = {
  handoff: "opening…",
  opening: "opening…",
  running: "attached",
  closing: "closing…",
};

/** One row's parts, so the line fits in `columns`: the Request is cut first, then the attach's word. */
const rowParts = (row: Row, nowMs: number, columns: number) => {
  const { thread } = row;
  const status = thread.attach?.status;
  const indent = "  ".repeat(row.depth);
  const dot = status === "running" ? ATTACHED_DOT : "";
  const head = `${indent}${dot}${thread.name}`;
  const attention = thread.attentionCount === 0 ? "" : ` !${thread.attentionCount}`;
  const served = thread.servedRequest;
  const age = served === null ? "" : ` ${ageOf(served.openedAt, nowMs)}`;
  const word = status === undefined ? "" : ` ${ATTACH_WORDS[status]}`;
  const bare = `${head} ${thread.harness} ${thread.turnState}${age}${attention}`.length;
  const attach = bare + word.length > columns ? "" : word;
  // The Request takes the room left, after the space before it.
  const room = columns - bare - attach.length - 1;
  const request = served === null ? "" : cut(served.firstLine, room);
  return {
    indent,
    dot,
    name: thread.name,
    harness: thread.harness,
    state: thread.turnState,
    attach,
    running: status === "running",
    request,
    age,
    attention,
  };
};

/** One line of `regent list --watch --json`: its Threads, or undefined for any other line. */
const parseLine = (line: string): ReadonlyArray<Listed> | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null || !("threads" in parsed)) return undefined;
    return Array.isArray(parsed.threads) ? (parsed.threads as ReadonlyArray<Listed>) : undefined;
  } catch {
    return undefined;
  }
};

export const register: Register = (on) => {
  /** The Thread's descendants, as the watch last printed them. */
  let listed: ReadonlyArray<Listed> = [];
  /** This regent's CLI, as `[node, cli]`, once the session is known to be a Thread's. */
  let regent: readonly [string, string] | undefined;

  on("session.start", async ($, e, next) => {
    const started = await next(e);
    const thread = await $.env.get("REGENT_THREAD");
    const node = await $.env.get("REGENT_NODE");
    const cli = await $.env.get("REGENT_CLI");
    // A headless process has no band to draw. A Daemon from before #491 names no CLI.
    if (!thread || !node || !cli || (await $.env.get("REGENT_HEADLESS"))) return started;
    regent = [node, cli];
    const argv = [node, cli, "list", "--watch", "--json", "--descendants-of", thread];
    const show = (threads: ReadonlyArray<Listed>) => {
      listed = threads;
      $.ui.invalidate("ui.render");
    };
    // The watch runs for the session's life, after this hook returns. It ends with the module,
    // whose calls then reject.
    const watch = async () => {
      const env = await $.process.hookEnv();
      let wait = RESTART_FIRST_MS;
      for (;;) {
        let pending = "";
        let printed = false;
        try {
          for await (const { stream, text } of $.process.spawn({ argv, env })) {
            if (stream !== "stdout") continue;
            const lines = (pending + text).split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
              const threads = parseLine(line);
              if (threads === undefined) continue;
              printed = true;
              // regent's "in play" (`isInPlay`, src/fleet/scope.ts), restated: a mod runs outside
              // regent's module graph and cannot import it.
              show(
                threads.filter((thread) => thread.archivedAt === null && thread.settledAt == null),
              );
            }
          }
        } catch (error) {
          $.ui.log(`regent band: ${String(error)}`, { to: "debug" });
        }
        // It ended: the Daemon went away for good, or the CLI failed. Start it again, slower
        // each time it ends without printing.
        show([]);
        wait = printed ? RESTART_FIRST_MS : Math.min(wait * 2, RESTART_CAP_MS);
        await $.clock.sleep(wait);
      }
    };
    watch().catch(() => undefined);
    $.clock.every(AGE_EVERY_MS, () => {
      if (listed.length > 0) $.ui.invalidate("ui.render");
    });
    return started;
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const cli = regent;
    if (e.props.hasSurvey || cli === undefined || listed.length === 0) return next(e);
    const { Box, Button, Text } = $.ui.resolve(e);
    const nowMs = await $.clock.now();
    const rows = treeRows(listed);
    const shown = rows.length > MAX_ROWS ? rows.slice(0, MAX_ROWS - 1) : rows;
    const attach = async (thread: Listed) => {
      const status = thread.attach?.status;
      // The attach under way opens the TUI; another would only wait for the same one.
      if (status === "handoff" || status === "opening") {
        $.ui.toast(`${thread.name} is opening; its TUI appears when it is ready.`);
        return;
      }
      const env = await $.process.hookEnv();
      const { exitCode, stderr } = await $.process.run([...cli, "attach", thread.id, "--focus"], {
        env,
      });
      if (exitCode !== 0) $.ui.toast(stderr.trim() || `regent attach ${thread.name} failed.`);
    };
    return (
      <Box flexDirection="column">
        {shown.map((row) => {
          const parts = rowParts(row, nowMs, e.props.bodyColumns);
          return (
            <Button key={row.thread.id} plain onPress={() => attach(row.thread)}>
              {parts.indent}
              <Text color="green">{parts.dot}</Text>
              {parts.name} <Text dimColor>{parts.harness}</Text>{" "}
              <Text color={STATE_COLORS[parts.state] ?? "gray"}>{parts.state}</Text>
              <Text dimColor={!parts.running}>{parts.attach}</Text>
              {parts.request === "" ? "" : " "}
              <Text dimColor>
                {parts.request}
                {parts.age}
              </Text>
              <Text color="yellow">{parts.attention}</Text>
            </Button>
          );
        })}
        {shown.length < rows.length ? (
          <Text dimColor>+{rows.length - shown.length} more</Text>
        ) : null}
      </Box>
    );
  });
};
