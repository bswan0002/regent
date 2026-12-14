/**
 * The list `@` opens over Chat's composer (#902), after OpenCode's prompt autocomplete
 * (`packages/tui/src/component/prompt/autocomplete.tsx`): Enter accepts, Tab opens a directory,
 * the ends wrap. Accepting only edits the draft. Deviations:
 * - Pasting an `@name` never opens it, so the Enter after a paste still sends.
 * - With nothing to accept, Enter closes it and sends, where OpenCode's does nothing.
 * - Once dismissed it stays closed for that `@`.
 * - Ctrl+P and Ctrl+N do not move in it: Ctrl+P is the palette's (#896).
 */
import type { Key } from "ink";
import { useEffect, useRef } from "react";
import type { Mention } from "../headless/mentions.ts";
import { deliberatePress } from "./bindings.ts";
import { acceptMention, type Draft, openDirectory, type Trigger, triggerOf } from "./chatEditor.ts";
import { oneLine } from "./chatFrame.ts";
import type { ChatSource } from "./chatSource.ts";
import { useInputState } from "./inputState.ts";
import { cells, clipMiddle, fitLine, type Line, seg } from "./line.ts";

/** One row. Any source of mentions gives these, whatever its kind. */
type Suggestion = Pick<Mention, "kind" | "target">;

interface Found {
  readonly threadId: string;
  readonly query: string;
  readonly items: readonly Suggestion[];
  readonly failed: boolean;
}

/** The `@` it is open for, and the directory last opened there. */
interface Session {
  readonly threadId: string;
  readonly at: number;
  readonly opened?: Trigger;
}

const MAX_ROWS = 10;

const search = async (source: ChatSource, threadId: string, query: string): Promise<Found> => {
  try {
    const paths = await source.paths!(threadId, query);
    const items = paths.map(({ kind, path }) => ({ kind, target: path }));
    return { threadId, query, items: items.slice(0, MAX_ROWS), failed: false };
  } catch {
    return { threadId, query, items: [], failed: true };
  }
};

export interface PickerOptions {
  readonly source: ChatSource;
  readonly threadId: string;
  /** Whether the composer holds a Message that can be edited now. */
  readonly enabled: boolean;
  /** The draft as drawn, and as the keys read since have left it. */
  readonly draft: Draft;
  readonly current: () => Draft;
  readonly edit: (change: (draft: Draft) => Draft) => void;
}

export const usePicker = ({ source, threadId, enabled, draft, current, edit }: PickerOptions) => {
  const [session, open, openNow] = useInputState<Session | null>(null);
  /** The `@` it was closed for, until that is gone. */
  const dismissed = useRef<number | null>(null);
  const [found, setFound, foundNow] = useInputState<Found | null>(null);
  const [choice, choose, choiceNow] = useInputState({ query: "", index: 0 });

  const triggerIn = (d: Draft, held: Session | null) => {
    const trigger = held && enabled ? triggerOf(d, held.opened) : null;
    return trigger && trigger.at === held!.at && held!.threadId === threadId ? trigger : null;
  };
  const answers = (results: Found | null, query: string): results is Found =>
    results?.threadId === threadId && results.query === query;
  const trigger = triggerIn(draft, session);
  const query = trigger?.query;
  useEffect(() => {
    if (query === undefined) return setFound(null);
    let stale = false;
    void search(source, threadId, query).then((result) => {
      if (!stale) setFound(result);
    });
    return () => {
      stale = true;
    };
  }, [source, threadId, query, setFound]);

  const indexFor = (picked: typeof choice, wanted: string) =>
    picked.query === wanted ? picked.index : 0;
  /** Follow the draft after a key. Only typing opens the list: the cursor may pass an old `@`. */
  const track = (typed: boolean) => {
    const held = openNow.current;
    const next = enabled ? triggerOf(current(), held?.opened) : null;
    if (!next) {
      open(null);
      dismissed.current = null;
    } else if (next.at === dismissed.current) open(null);
    else if (held?.at !== next.at) open(typed ? { threadId, at: next.at } : null);
  };
  const close = (at: number) => {
    open(null);
    dismissed.current = at;
  };
  const accept = (trigger: Trigger, item: Suggestion) => {
    open(null);
    edit((d) => acceptMention(d, trigger, item));
  };

  /** Whether the key was the list's. */
  const onKey = (key: Key) => {
    const now = triggerIn(current(), openNow.current);
    if (!now || key.eventType === "release") return false;
    if (key.escape) {
      close(now.at);
      return true;
    }
    if (key.shift || key.ctrl || key.meta) return false;
    const entering = key.return || key.tab;
    if (!entering && !key.upArrow && !key.downArrow) return false;
    const results = foundNow.current;
    // Never accept a row found for other text, nor send while the answer is on its way.
    if (!answers(results, now.query)) return true;
    const { items } = results;
    if (!items.length) {
      if (!key.return || !deliberatePress(key)) return true;
      close(now.at);
      return false;
    }
    const index = indexFor(choiceNow.current, now.query);
    if (!entering) {
      const by = key.upArrow ? -1 : 1;
      choose({ query: now.query, index: (index + by + items.length) % items.length });
      return true;
    }
    if (!deliberatePress(key)) return true;
    const item = items[index]!;
    if (key.tab && item.kind === "directory") {
      open({ threadId, at: now.at, opened: { at: now.at, query: item.target } });
      edit((d) => openDirectory(d, now, item.target));
    } else accept(now, item);
    return true;
  };

  /** The rows over the conversation's last ones, or null while it is closed. */
  const view = (width: number, room: number) => {
    if (!trigger) return null;
    // The last answer stays on screen while the next is on its way.
    const shown = found?.threadId === threadId ? found : null;
    const items = shown?.items ?? [];
    const index = Math.min(indexFor(choice, trigger.query), Math.max(0, items.length - 1));
    const height = Math.max(1, Math.min(room, items.length));
    const top = Math.max(0, index - height + 1);
    const status = !shown
      ? "Searching…"
      : shown.failed
        ? "Could not search files. Keep typing to try again."
        : "No matching files or directories";
    const row = (line: Line, tint: "selection" | "hover") =>
      fitLine(line, width, { ellipsis: true }).map((part) => ({ ...part, tint }));
    const lines = items.length
      ? items.slice(top, top + height).map(({ kind, target }, i) => {
          const selected = top + i === index;
          const label = width >= 40 ? kind : "";
          const spare = width - 2 - (label ? cells(label) + 3 : 0);
          const name = clipMiddle("@" + oneLine(target), spare);
          return row(
            [
              seg(selected ? "› " : "  ", "action", true),
              seg(name, "text", selected),
              seg(" ".repeat(Math.max(0, width - 2 - cells(name) - cells(label) - 1))),
              seg(label, "muted"),
            ],
            selected ? "selection" : "hover",
          );
        })
      : [row([seg("  "), seg(status, shown?.failed ? "err" : "muted")], "hover")];
    const picked = items[index];
    return {
      lines,
      hints: [
        ...(picked ? ["↵ insert"] : []),
        ...(picked?.kind === "directory" ? ["Tab open"] : []),
        "Esc close",
      ],
      /** A click on a drawn row, counted from the first. */
      click: (line: number) => {
        const item = items[top + line];
        const now = triggerIn(current(), openNow.current);
        if (item && now && answers(found, now.query)) accept(now, item);
      },
    };
  };

  return {
    onKey,
    track,
    /** Text that was pasted is literal. One already open goes on searching for it. */
    pasted: () => {
      const held = openNow.current;
      const next = enabled ? triggerOf(current(), held?.opened) : null;
      if (next && held?.at !== next.at) close(next.at);
      else track(false);
    },
    view,
  };
};
