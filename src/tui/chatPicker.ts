/**
 * The list `@` opens over Chat's composer (#902, #903), after OpenCode's prompt autocomplete
 * (`packages/tui/src/component/prompt/autocomplete.tsx`): Enter accepts, Tab opens a directory,
 * the ends wrap. Skills match on their names alone and come before paths, which keep the search's
 * order. Accepting only edits the draft. Deviations:
 * - Skills and paths load apart, and each can fail alone. Rows that come late never move the
 *   choice to another item.
 * - A skill can be mentioned more than once: its place in the text says when to use it.
 * - Pasting an `@name` never opens it, so the Enter after a paste still sends.
 * - With nothing to accept, Enter closes it, where OpenCode's does nothing. The next one sends.
 * - Once dismissed it stays closed for that `@`.
 * - Ctrl+P and Ctrl+N do not move in it: Ctrl+P is the palette's (#896).
 */
import fuzzysort from "fuzzysort";
import type { Key } from "ink";
import { useEffect, useRef } from "react";
import type { ThreadSkill } from "../threads/operations.ts";
import { deliberatePress } from "./bindings.ts";
import {
  acceptMention,
  type Draft,
  openDirectory,
  type Selection,
  type Trigger,
  triggerOf,
} from "./chatEditor.ts";
import { oneLine } from "./chatFrame.ts";
import type { ChatSource } from "./chatSource.ts";
import { useInputState } from "./inputState.ts";
import { cells, clipLine, clipMiddle, fitLine, type Line, seg } from "./line.ts";

/** One row. Any source of mentions gives these, whatever its kind. */
type Suggestion = Selection & { readonly description?: string };

/** The paths found for a query. */
interface Found {
  readonly threadId: string;
  readonly query: string;
  readonly items: readonly Suggestion[];
  readonly failed: boolean;
}

/** The skills of the Thread's harness, whatever the query. */
interface Skills {
  readonly threadId: string;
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

const listSkills = async (source: ChatSource, threadId: string): Promise<Skills> => {
  try {
    const found = (await source.skills?.(threadId)) ?? [];
    const items = found.map(({ name, ...rest }: ThreadSkill): Suggestion => ({
      kind: "skill",
      target: name,
      ...rest,
    }));
    return { threadId, items, failed: false };
  } catch {
    return { threadId, items: [], failed: true };
  }
};

/** OpenCode's scoring: at least 0.5, and a name that starts with the query counts twice. */
const matchingSkills = (skills: readonly Suggestion[], query: string) => {
  if (query === "") return skills;
  const found = fuzzysort.go(query, skills, {
    keys: ["target"],
    threshold: 0.5,
    scoreFn: (result: Fuzzysort.KeysResult<Suggestion>) =>
      result.score * (result.obj.target.startsWith(query) ? 2 : 1),
  });
  // fuzzysort otherwise keeps every query it has seen.
  fuzzysort.cleanup();
  // It leaves equal scores in any order. Keep the harness's.
  const order = new Map(skills.map((skill, i) => [skill, i]));
  return [...found]
    .sort((a, b) => b.score - a.score || order.get(a.obj)! - order.get(b.obj)!)
    .map(({ obj }) => obj);
};

const keyOf = ({ kind, target, path = "" }: Suggestion) => [kind, target, path].join("\n");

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
  const [skills, setSkills, skillsNow] = useInputState<Skills | null>(null);
  /** The item chosen for a query. None is the first. */
  const [choice, choose, choiceNow] = useInputState<{
    readonly query: string;
    readonly item?: Suggestion;
  }>({ query: "" });

  const triggerIn = (d: Draft, held: Session | null) => {
    const trigger = held && enabled ? triggerOf(d, held.opened) : null;
    return trigger && trigger.at === held!.at && held!.threadId === threadId ? trigger : null;
  };
  const answers = (results: Found | null, query: string): results is Found =>
    results?.threadId === threadId && results.query === query;
  /**
   * Skills, then paths. `live` says how many can be accepted: skills always match the text as it
   * is, and paths only once their search has answered for it. The last answer's stay on screen.
   */
  const rowsFor = (
    query: string,
    paths: Found | null,
    known: Skills | null,
    picked: typeof choice,
  ) => {
    const named = known?.threadId === threadId ? matchingSkills(known.items, query) : [];
    const here = paths?.threadId === threadId ? paths.items : [];
    const all = [...named, ...here];
    const items = query === "" ? all : all.slice(0, MAX_ROWS);
    // Late skills can push the chosen row past the last one. It stays, in the last one's place.
    const index = indexFor(picked, query, all);
    if (index >= items.length && index > 0) items.splice(-1, 1, all[index]!);
    return { items, live: answers(paths, query) ? items.length : named.length };
  };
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
  const at = trigger?.at;
  useEffect(() => {
    if (at === undefined) return;
    let stale = false;
    void listSkills(source, threadId).then((result) => {
      if (stale) return;
      // These go above the paths, so hold on to the row an Enter would accept. Before a query or
      // a move, nobody has asked for that row yet.
      const wanted = triggerIn(current(), openNow.current)?.query;
      if (wanted !== undefined) {
        const { items, live } = rowsFor(
          wanted,
          foundNow.current,
          skillsNow.current,
          choiceNow.current,
        );
        const index = indexFor(choiceNow.current, wanted, items);
        const { query, item } = choiceNow.current;
        const asked = wanted !== "" || (query === wanted && item !== undefined);
        if (asked && index < live) choose({ query: wanted, item: items[index]! });
      }
      setSkills(result);
    });
    return () => {
      stale = true;
    };
  }, [source, threadId, at]);

  /** The chosen row, or the first once a later answer no longer has it. */
  const indexFor = (picked: typeof choice, wanted: string, items: readonly Suggestion[]) => {
    if (picked.query !== wanted || !picked.item) return 0;
    const key = keyOf(picked.item);
    return Math.max(
      0,
      items.findIndex((item) => keyOf(item) === key),
    );
  };
  const close = (at: number) => {
    open(null);
    dismissed.current = at;
  };
  /**
   * Follow the draft after what changed it. Only typing opens the list: the cursor may pass an old
   * `@`, and a pasted one is text.
   */
  const track = (by: "typing" | "paste" | "other") => {
    const held = openNow.current;
    const next = enabled ? triggerOf(current(), held?.opened) : null;
    if (!next) {
      open(null);
      dismissed.current = null;
    } else if (next.at === dismissed.current) open(null);
    else if (held?.at !== next.at && by === "paste") close(next.at);
    else if (held?.at !== next.at) open(by === "typing" ? { threadId, at: next.at } : null);
  };
  const accept = (trigger: Trigger, { description: _, ...selected }: Suggestion) => {
    open(null);
    edit((d) => acceptMention(d, trigger, selected));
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
    const answered = answers(foundNow.current, now.query);
    const { items, live } = rowsFor(
      now.query,
      foundNow.current,
      skillsNow.current,
      choiceNow.current,
    );
    if (live === 0) {
      // Never accept a row found for other text, nor send while the answer is on its way.
      if (answered && key.return && deliberatePress(key)) close(now.at);
      return true;
    }
    const index = indexFor(choiceNow.current, now.query, items);
    if (!entering) {
      const by = key.upArrow ? -1 : 1;
      const from = Math.min(index, live - 1);
      choose({ query: now.query, item: items[(from + by + live) % live]! });
      return true;
    }
    if (index >= live || !deliberatePress(key)) return true;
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
    const shown = found?.threadId === threadId ? found : null;
    const known = skills?.threadId === threadId ? skills : null;
    const { items, live } = rowsFor(trigger.query, found, skills, choice);
    const index = indexFor(choice, trigger.query, items);
    // A source that is missing says so beside the other's rows, where there is a row to spare.
    const gap = known?.failed
      ? "Skills unavailable"
      : shown?.failed
        ? "Could not search files. Keep typing to try again."
        : known
          ? ""
          : "Finding skills…";
    const status =
      gap && shown && !(known?.failed && shown.failed)
        ? gap
        : !shown
          ? "Searching…"
          : shown.failed
            ? "Could not search files or skills. Keep typing to try again."
            : "No matching files, directories or skills";
    const noted = items.length > 0 && gap !== "" && shown !== null && room > 1;
    const height = Math.max(1, Math.min(room - (noted ? 1 : 0), MAX_ROWS, items.length));
    const top = Math.max(0, index - height + 1);
    const row = (line: Line, tint: "selection" | "hover") =>
      fitLine(line, width, { ellipsis: true }).map((part) => ({ ...part, tint }));
    const note = (text: string) =>
      row([seg("  "), seg(text, known?.failed || shown?.failed ? "err" : "muted")], "hover");
    const lines = items.length
      ? items.slice(top, top + height).map(({ kind, target, path, description }, i) => {
          const selected = top + i === index;
          const label = width >= 40 ? kind : "";
          const spare = width - 2 - (label ? cells(label) + 3 : 0);
          const name = clipMiddle("@" + oneLine(target), spare);
          // Only the file tells two skills of one name apart.
          const about = oneLine(path ?? description ?? "");
          const left = spare - cells(name) - 2;
          const context =
            about && left >= 8
              ? "  " +
                clipLine([seg(about)], left, { ellipsis: true })
                  .map(({ text }) => text)
                  .join("")
              : "";
          return row(
            [
              seg(selected ? "› " : "  ", "action", true),
              seg(name, "text", selected),
              seg(context, "muted"),
              seg(
                " ".repeat(
                  Math.max(0, width - 2 - cells(name) - cells(context) - cells(label) - 1),
                ),
              ),
              seg(label, "muted"),
            ],
            selected ? "selection" : "hover",
          );
        })
      : [note(status)];
    if (noted) lines.push(note(gap));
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
        const item = line < height ? items[top + line] : undefined;
        const now = triggerIn(current(), openNow.current);
        if (item && now?.query === trigger.query && top + line < live) accept(now, item);
      },
    };
  };

  return { onKey, track, view };
};
