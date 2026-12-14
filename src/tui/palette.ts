/**
 * Ctrl+P (#897): one searchable list of the Threads waiting for you, those visited in this run of
 * the TUI, and the commands that apply now. It follows OpenCode's `dialog-select.tsx` and
 * `command-palette.tsx`: a dialog over the dimmed screen, with the query on top and the shortcuts
 * at the right. Unlike OpenCode's, it holds both Threads and commands.
 *
 * Rows are chosen by identity, never by place, as results change while the list is open. A Thread
 * that starts to wait meanwhile joins only when the user asks (`arrivals`).
 *
 * The first half is a model and its geometry, which draws no frame. `usePalette` holds the state
 * and the input.
 */
import { Box, type Key } from "ink";
import { createElement as h, type ReactElement } from "react";
import { isLive } from "../fleet/scope.ts";
import { deliberatePress, type PaletteCommand } from "./bindings.ts";
import { editDraft, emptyDraft, editorView, type Draft, pasteDraft } from "./chatEditor.ts";
import { oneLine } from "./chatFrame.ts";
import type { FleetThread } from "./fleetModel.ts";
import type { InboxRow, ItemWhat } from "./inboxRows.ts";
import { useInputState } from "./inputState.ts";
import { cells, clipLine, fitLine, type Line, seg, TextLine } from "./line.ts";
import type { Motion, MouseHandlers } from "./mouse.ts";
import { STATE_GLYPHS, STATE_ROLES } from "./rows.ts";

/** What the palette lists, as the app has it now. */
export interface PaletteModel {
  readonly threads: ReadonlyArray<FleetThread>;
  /** Every open item, in the Inbox's order, whatever project the Fleet shows. */
  readonly items: ReadonlyArray<InboxRow>;
  /** The Threads visited in this run of the TUI, latest first. */
  readonly recent: ReadonlyArray<string>;
  /** The Thread Chat shows, which Recent leaves out. */
  readonly current: string | null;
  /** The TUI's own project, or null outside one. */
  readonly home: string | null;
  readonly commands: ReadonlyArray<PaletteCommand>;
}

export interface PaletteState {
  readonly query: Draft;
  readonly everyProject: boolean;
  /** What Waiting for you listed when the list was made, in the order it had then. */
  readonly waiting: ReadonlyArray<InboxRow>;
  /** Those that joined it since, which stay marked until the palette closes. */
  readonly fresh: ReadonlySet<string>;
  /** The selected row's id. It stays when that row goes, so no other takes its place. */
  readonly selected: string | null;
  /** Where the selected row was last, for the arrows once it is gone. */
  readonly at: number;
  readonly notice: string | null;
}

type PaletteRow =
  | {
      readonly kind: "thread";
      readonly id: string;
      readonly thread: FleetThread;
      readonly reason: string | null;
      readonly fresh: boolean;
    }
  | { readonly kind: "arrivals"; readonly id: "arrivals"; readonly count: number }
  | { readonly kind: "command"; readonly id: string; readonly command: PaletteCommand };

interface Section {
  readonly title: string;
  readonly rows: ReadonlyArray<PaletteRow>;
}

/** A query is one line. More than this is a paste that names no Thread. */
const QUERY_MAX = 200;

/** What was typed, without the `>` that leaves only commands. */
const parsed = (query: string) => {
  const text = query.trim().toLowerCase();
  const commands = text.startsWith(">");
  return { commands, text: commands ? text.slice(1).trim() : text };
};

/**
 * How well the names match, 0 the best, or null when a word of the query is in neither the names
 * nor `more`: a whole name, a name's start, the starts of its words, then anywhere.
 */
const rank = (text: string, names: ReadonlyArray<string>, more: ReadonlyArray<string>) => {
  if (text === "") return 0;
  const lower = names.map((name) => name.toLowerCase());
  if (lower.includes(text)) return 0;
  if (lower.some((name) => name.startsWith(text))) return 1;
  const typed = text.split(/\s+/);
  const starts = lower.flatMap((name) => name.split(/[^\p{L}\p{N}]+/u));
  if (typed.every((word) => starts.some((start) => start.startsWith(word)))) return 2;
  if (typed.every((word) => lower.some((name) => name.includes(word)))) return 3;
  const all = [...lower, ...more.map((each) => each.toLowerCase())];
  return typed.every((word) => all.some((each) => each.includes(word))) ? 4 : null;
};

const rankThread = (text: string, { name, project, role }: FleetThread) =>
  rank(text, [name], [project, role ?? ""]);

const inScope = (thread: FleetThread, { home }: PaletteModel, everyProject: boolean) =>
  isLive(thread) && (everyProject || home === null || thread.project === home);

const REASONS: Readonly<Record<ItemWhat, string>> = {
  approval: "needs approval",
  question: "asks you",
  message: "Message",
  budget: "Wake budget spent",
  failure: "problem",
  other: "problem",
};

/** The most urgent thing the Thread waits for, and how many more there are. */
const reasonOf = (model: PaletteModel, id: string) => {
  const [first, ...rest] = model.items.filter((item) => item.item && item.threadId === id);
  if (!first) return null;
  return REASONS[first.what] + (rest.length ? ` +${rest.length}` : "");
};

type Search = Pick<PaletteState, "query" | "everyProject">;

/** The items of the Threads that wait and match, most urgent first. */
const waitingNow = (model: PaletteModel, { query, everyProject }: Search) => {
  const { commands, text } = parsed(query.text);
  if (commands) return [];
  const byId = new Map(model.threads.map((thread) => [thread.id, thread]));
  return model.items.filter(({ item, threadId }) => {
    const thread = item && threadId ? byId.get(threadId) : undefined;
    return thread && inScope(thread, model, everyProject) && rankThread(text, thread) !== null;
  });
};

const threadsOf = (items: ReadonlyArray<InboxRow>) => [
  ...new Set(items.flatMap(({ threadId }) => threadId ?? [])),
];

/** The Threads listed as waiting that still wait for what they did, in their first order. */
const stillWaiting = (model: PaletteModel, { waiting }: PaletteState) => {
  const unresolved = new Set(model.items.flatMap(({ item, key }) => (item ? [key] : [])));
  const held = new Set(threadsOf(waiting.filter(({ key }) => unresolved.has(key))));
  return threadsOf(waiting).filter((id) => held.has(id));
};

/** What the palette lists now. */
const paletteSections = (model: PaletteModel, state: PaletteState): ReadonlyArray<Section> => {
  const { commands: commandsOnly, text } = parsed(state.query.text);
  const byId = new Map(model.threads.map((thread) => [thread.id, thread]));
  const row = (thread: FleetThread): PaletteRow => ({
    kind: "thread",
    id: `thread:${thread.id}`,
    thread,
    reason: reasonOf(model, thread.id),
    fresh: state.fresh.has(thread.id),
  });
  const listed = new Set(stillWaiting(model, state));
  const held = [...listed].flatMap((id) => {
    const thread = byId.get(id);
    return thread && isLive(thread) ? [thread] : [];
  });
  const count = threadsOf(waitingNow(model, state)).filter((id) => !listed.has(id)).length;
  const waiting: Section = {
    title: "Waiting for you",
    rows: [
      ...held.map(row),
      ...(count ? [{ kind: "arrivals", id: "arrivals", count } as const] : []),
    ],
  };
  const recentAt = (id: string) => {
    const at = model.recent.indexOf(id);
    return at < 0 ? model.recent.length : at;
  };
  const others = commandsOnly
    ? []
    : model.threads
        .filter(
          (thread) =>
            !listed.has(thread.id) &&
            inScope(thread, model, state.everyProject) &&
            (text !== "" || (model.recent.includes(thread.id) && thread.id !== model.current)),
        )
        .flatMap((thread) => {
          const tier = rankThread(text, thread);
          return tier === null ? [] : [{ thread, tier }];
        })
        .sort((a, b) => a.tier - b.tier || recentAt(a.thread.id) - recentAt(b.thread.id));
  const commands = model.commands
    .flatMap((command) => {
      const tier = rank(text, [command.title, ...command.aliases], []);
      return tier === null ? [] : [{ command, tier }];
    })
    .sort((a, b) => a.tier - b.tier);
  const best = (tiers: ReadonlyArray<number | null>) =>
    Math.min(...tiers.map((tier) => tier ?? Infinity), Infinity);
  return (
    [
      // Arrivals alone take no place above what is already listed.
      { section: waiting, tier: best(held.map((thread) => rankThread(text, thread))) },
      {
        section: {
          title: text === "" ? "Recent" : "Threads",
          rows: others.map(({ thread }) => row(thread)),
        },
        tier: best(others.map(({ tier }) => tier)),
      },
      {
        section: {
          title: "Commands",
          rows: commands.map(({ command }): PaletteRow => ({
            kind: "command",
            id: command.id,
            command,
          })),
        },
        tier: best(commands.map(({ tier }) => tier)),
      },
    ] satisfies ReadonlyArray<{ readonly section: Section; readonly tier: number }>
  )
    .sort((a, b) => (text === "" ? 0 : a.tier === b.tier ? 0 : a.tier - b.tier))
    .flatMap(({ section }) => (section.rows.length ? [section] : []));
};

const rowsOf = (model: PaletteModel, state: PaletteState) =>
  paletteSections(model, state).flatMap(({ rows }) => rows);

const select = (
  model: PaletteModel,
  state: PaletteState,
  id: string | null | undefined,
): PaletteState => {
  const rows = rowsOf(model, state);
  const at = Math.max(
    0,
    rows.findIndex((row) => row.id === id),
  );
  return { ...state, selected: rows[at]?.id ?? null, at, notice: null };
};

/** A new list for the query and scope, with `keep` selected if it is there, else the first row. */
const search = (model: PaletteModel, by: Search, keep?: string | null) =>
  select(
    model,
    {
      query: by.query,
      everyProject: by.everyProject,
      waiting: waitingNow(model, by),
      fresh: new Set(),
      selected: null,
      at: 0,
      notice: null,
    },
    keep,
  );

/** Moves the selection, from where a row that is gone was. */
const moved = (model: PaletteModel, state: PaletteState, by: number) => {
  const rows = rowsOf(model, state);
  const found = rows.findIndex((row) => row.id === state.selected);
  const from = found >= 0 ? found : by > 0 ? state.at - 1 : state.at;
  return select(model, state, rows[Math.min(rows.length - 1, Math.max(0, from + by))]?.id);
};

/** Lets the arrivals in, in the usual order, with the first of them selected. */
const merged = (model: PaletteModel, state: PaletteState) => {
  const waiting = waitingNow(model, state);
  const listed = stillWaiting(model, state);
  const arrived = threadsOf(waiting).filter((id) => !listed.includes(id));
  const next = { ...state, waiting, fresh: new Set([...state.fresh, ...arrived]) };
  return select(model, next, `thread:${arrived[0]}`);
};

/** A line of the dialog: what it says, and the row or the control a click on it is for. */
interface DialogLine {
  readonly line: Line;
  readonly row?: PaletteRow;
}

interface Dialog {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly lines: ReadonlyArray<DialogLine>;
  /** The scope's hint, by 0-based screen cells, or null when it is not shown. */
  readonly scope: { readonly row: number; readonly start: number; readonly end: number } | null;
}

const fitBetween = (left: Line, right: Line, width: number): Line => {
  const room = width - cells(right) - (right.length ? 2 : 0);
  // Short of room, what the row is comes first.
  if (room < Math.min(cells(left), 12)) return fitLine(left, width, { ellipsis: true });
  return [
    ...fitLine(left, room, { ellipsis: true }),
    ...(right.length ? [seg("  "), ...right] : []),
  ];
};

const rowLine = (row: PaletteRow, width: number, showProject: boolean): Line => {
  switch (row.kind) {
    case "thread": {
      const { thread, reason, fresh } = row;
      return fitBetween(
        [
          seg(STATE_GLYPHS[thread.turnState], STATE_ROLES[thread.turnState]),
          seg(" "),
          seg(oneLine(thread.name), fresh ? "fresh" : "text"),
          ...(reason ? [seg(`  ${reason}`, "muted")] : []),
        ],
        showProject ? [seg(oneLine(thread.project), "muted")] : [],
        width,
      );
    }
    case "arrivals":
      return fitLine(
        [seg(`↓ Show ${row.count} new result${row.count === 1 ? "" : "s"}`, "fresh")],
        width,
        { ellipsis: true },
      );
    case "command": {
      const { title, target, shortcut } = row.command;
      return fitBetween(
        [seg(title), ...(target ? [seg(`  ${oneLine(target)}`, "muted")] : [])],
        shortcut ? [seg(shortcut, "muted")] : [],
        width,
      );
    }
  }
};

/** The dialog on a screen of `columns` by `rows`. It drops its own parts before its results. */
const paletteDialog = (
  model: PaletteModel,
  state: PaletteState,
  screen: { readonly columns: number; readonly rows: number },
  hovered: string | null = null,
): Dialog => {
  const width = screen.columns < 24 ? screen.columns : Math.min(64, screen.columns - 2);
  const height = screen.rows <= 12 ? screen.rows : Math.min(screen.rows - 4, 24);
  const top = Math.floor((screen.rows - height) / 2);
  const left = Math.floor((screen.columns - width) / 2);
  const bordered = height >= 5 && width >= 12;
  const footed = height >= 7;
  const spaced = height >= 12;
  const pad = bordered ? 2 : 0;
  const inner = Math.max(1, width - 2 * pad);
  const everywhere = state.everyProject || model.home === null;

  const listed: DialogLine[] = [];
  const row = (each: PaletteRow): DialogLine => {
    const tint =
      each.id === state.selected
        ? ("selection" as const)
        : each.id === hovered
          ? ("hover" as const)
          : undefined;
    const line = rowLine(each, inner, everywhere);
    return {
      row: each,
      line: tint
        ? line.map((part) => ({ ...part, tint, ...(tint === "selection" ? { bold: true } : {}) }))
        : line,
    };
  };
  for (const { title, rows } of paletteSections(model, state)) {
    if (spaced && listed.length) listed.push({ line: [] });
    listed.push({ line: [seg(title, "info", true)] }, ...rows.map(row));
  }
  if (!listed.length) listed.push({ line: [seg("No matches", "muted")] });

  const room = Math.max(1, height - 1 - (bordered ? 2 : 0) - (footed ? 1 : 0) - (spaced ? 2 : 0));
  const count = listed.filter((line) => line.row).length;
  const place = listed.findIndex((line) => line.row?.id === state.selected);
  const centre = place >= 0 ? place : Math.min(state.at, count);
  const first = Math.max(0, Math.min(centre - Math.floor(room / 2), listed.length - room));
  const list = listed.slice(first, first + room);
  while (list.length < room) list.push({ line: [] });

  const typed = editorView(state.query, Math.max(1, inner - 2), 1).lines[0] ?? [];
  const query: Line = [
    seg("› ", "action", true),
    ...typed,
    ...(state.query.text ? [] : [seg("Find a Thread or command", "muted")]),
  ];

  const scopeHint =
    model.home === null ? null : `tab ${state.everyProject ? oneLine(model.home) : "all projects"}`;
  const hints = ["⏎ open", ...(scopeHint ? [scopeHint] : []), "> commands", "esc close"];
  const foot: Line[] = [];
  let scope: { start: number; end: number } | null = null;
  let used = 0;
  // The way to another scope is the one a narrow dialog keeps.
  const wanted = [...hints].sort((a, b) => Number(b === scopeHint) - Number(a === scopeHint));
  const kept = new Set<string>();
  for (const hint of wanted) {
    const size = cells(hint) + (kept.size ? 2 : 0);
    if (used + size > inner) continue;
    used += size;
    kept.add(hint);
  }
  let x = 0;
  for (const hint of hints) {
    if (!kept.has(hint)) continue;
    const [key = "", ...words] = hint.split(" ");
    if (x) {
      foot.push([seg("  ")]);
      x += 2;
    }
    const tint = hint === scopeHint && hovered === "scope" ? { tint: "hover" as const } : {};
    foot.push([
      { ...seg(key, "text"), ...tint },
      { ...seg(` ${words.join(" ")}`, "muted"), ...tint },
    ]);
    if (hint === scopeHint) scope = { start: x, end: x + cells(hint) };
    x += cells(hint);
  }
  const footer: Line = state.notice ? [seg(state.notice, "warn")] : foot.flat();

  const content: DialogLine[] = [
    { line: query },
    ...(spaced ? [{ line: [] }] : []),
    ...list,
    ...(spaced ? [{ line: [] }] : []),
    ...(footed ? [{ line: footer }] : []),
  ];
  const scopeRow = top + (bordered ? 1 : 0) + content.length - 1;
  const title = everywhere ? "All projects" : oneLine(model.home ?? "");
  const head = clipLine([seg(` ${title} `, "muted")], Math.max(0, width - 4));
  const lines: DialogLine[] = bordered
    ? [
        {
          line: [
            seg("╭─", "muted"),
            ...head,
            seg(`${"─".repeat(width - 3 - cells(head))}╮`, "muted"),
          ],
        },
        ...content.map((each) => ({
          ...each,
          line: [seg("│ ", "muted"), ...fitLine(each.line, inner), seg(" │", "muted")],
        })),
        { line: [seg(`╰${"─".repeat(width - 2)}╯`, "muted")] },
      ]
    : content.map((each) => ({ ...each, line: fitLine(each.line, inner) }));
  return {
    left,
    top,
    width,
    lines: lines.slice(0, height),
    scope:
      scope && footed && !state.notice
        ? { row: scopeRow, start: left + pad + scope.start, end: left + pad + scope.end }
        : null,
  };
};

const PaletteView = ({ dialog }: { readonly dialog: Dialog }): ReactElement =>
  h(
    Box,
    {
      position: "absolute",
      top: dialog.top,
      left: dialog.left,
      width: dialog.width,
      flexDirection: "column",
    },
    ...dialog.lines.map(({ line }, at) => h(TextLine, { key: at, line, width: dialog.width })),
  );

interface PaletteOptions {
  readonly screen: { readonly columns: number; readonly rows: number };
  /** What to list, read again for every event so that a command that no longer applies is gone. */
  readonly read: () => PaletteModel;
  /** Opens the Thread, or says why it could not. The palette closes first only on success. */
  readonly open: (thread: FleetThread) => string | null;
  /** Runs a command once the palette has closed, with the state it closed in. */
  readonly run: (command: PaletteCommand, from: PaletteState) => void;
  /** The user closed it without a choice. */
  readonly dismissed: () => void;
}

export const usePalette = ({ screen, read, open, run, dismissed }: PaletteOptions) => {
  const [shown, set, latest] = useInputState<PaletteState | null>(null);
  const [hovered, setHovered] = useInputState<string | null>(null);
  // Counts openings and closings, as both in one read leave `shown` as it was.
  const [turns, setTurns, latestTurns] = useInputState(0);
  const turn = (to: PaletteState | null) => {
    setHovered(null);
    setTurns(latestTurns.current + 1);
    set(to);
  };
  const close = () => turn(null);
  const dismiss = () => {
    close();
    dismissed();
  };
  const change = (next: (state: PaletteState, model: PaletteModel) => PaletteState) => {
    const state = latest.current;
    if (!state) return;
    setHovered(null);
    set(next(state, read()));
  };
  const ask = (query: Draft) =>
    change((state, model) =>
      // A move of the caret is no new search.
      query.text === state.query.text
        ? { ...state, query }
        : search(model, { query, everyProject: state.everyProject }),
    );
  const toggleScope = () =>
    change((state, model) =>
      model.home === null
        ? { ...state, notice: "Every project is shown already." }
        : search(model, { query: state.query, everyProject: !state.everyProject }),
    );
  /** Chooses the row with this id, and never the one now in its place. */
  const choose = (id: string | null) => {
    const state = latest.current;
    if (!state) return;
    const model = read();
    const row = rowsOf(model, state).find((each) => each.id === id);
    if (!row) return set({ ...state, notice: "That result is gone. Choose another." });
    if (row.kind === "arrivals") return set(merged(model, state));
    if (row.kind === "command") {
      close();
      return run(row.command, { ...state, selected: row.id });
    }
    const problem = open(row.thread);
    if (problem === null) return close();
    set({ ...state, notice: problem });
  };
  const type = (text: string) => {
    const state = latest.current;
    if (!state) return;
    const flat = text.replace(/[\s\u0000-\u001F\u007F]+/g, " ");
    const room = QUERY_MAX - state.query.text.length;
    if (flat && room > 0) ask(pasteDraft(state.query, flat.slice(0, room)));
  };
  const onInput = (input: string, key: Key) => {
    const state = latest.current;
    if (!state) return;
    if (key.escape) return dismiss();
    if (key.return) {
      if (!key.shift && deliberatePress(key)) choose(state.selected);
      return;
    }
    if (key.tab) return key.shift || key.eventType === "repeat" ? undefined : toggleScope();
    const page = key.pageUp || key.pageDown;
    if (key.upArrow || key.downArrow || page) {
      const by = (key.upArrow || key.pageUp ? -1 : 1) * (page ? 8 : 1);
      return change((was, model) => moved(model, was, by));
    }
    if (key.ctrl && input === "n") return change((was, model) => moved(model, was, 1));
    const edits =
      key.ctrl || key.meta || key.backspace || key.delete || key.leftArrow || key.rightArrow;
    if (edits || key.home || key.end) {
      // Ctrl+J is a new line in a Message, and nothing in a query.
      const query = editDraft(state.query, input, key, screen.columns, 1);
      return query.text.includes("\n") ? undefined : ask(query);
    }
    if (!key.super && !key.hyper) type(input);
  };

  const dialog = shown && paletteDialog(read(), shown, screen, hovered);
  const hit = ({ column, row }: Motion) => {
    if (!dialog) return undefined;
    const x = column - 1;
    const y = row - 1;
    if (x < dialog.left || x >= dialog.left + dialog.width) return undefined;
    if (y < dialog.top || y >= dialog.top + dialog.lines.length) return undefined;
    const { scope } = dialog;
    if (scope && y === scope.row && x >= scope.start && x < scope.end) return "scope";
    return dialog.lines[y - dialog.top]?.row?.id ?? null;
  };
  const mouse: MouseHandlers = {
    viewport: screen,
    onMotion: (at) => {
      const over = hit(at) ?? null;
      if (over !== hovered) setHovered(over);
    },
    onWheel: (direction) => change((state, model) => moved(model, state, direction)),
    onClick: (at) => {
      // An earlier event in this read may have changed what is under the pointer.
      if (!dialog || latest.current !== shown) return;
      const over = hit(at);
      if (over === undefined) return dismiss();
      if (at.button !== "left" || over === null) return;
      if (over === "scope") return toggleScope();
      choose(over);
    },
  };
  return {
    /** Whether the frame on the screen shows it. */
    shown: shown !== null,
    /** Whether it is open, as the latest key left it. */
    isOpen: () => latest.current !== null,
    /** Whether it opened or closed since that frame, so later input was typed at what is gone. */
    turned: () => latestTurns.current !== turns,
    /** Opens it on the current project, or as it was when a command led away from it. */
    show: (from: PaletteState | null = null) => {
      const model = read();
      turn(
        from
          ? search(model, from, from.selected)
          : search(model, { query: emptyDraft, everyProject: false }),
      );
    },
    dismiss,
    onInput,
    onPaste: type,
    mouse,
    view: dialog && h(PaletteView, { key: "palette", dialog }),
  };
};
