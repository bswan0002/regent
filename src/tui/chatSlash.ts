/**
 * The list a leading `/` opens over Chat's composer (#899), after OpenCode's prompt autocomplete
 * (`packages/tui/src/component/prompt/autocomplete.tsx`). It offers Regent's own commands, by their
 * slash names in `bindings.ts`. Any other `/name` is the harness's, and is sent as written. So,
 * unlike OpenCode's:
 * - It lists nothing for a name it does not know, and takes no key then.
 * - Enter runs an exact name or a row the user moved to. A first match nobody chose is sent.
 * - Tab completes a name and never runs it. Esc keeps the draft.
 * - The whole draft must be the name, as no command takes arguments.
 */
import type { Key } from "ink";
import { deliberatePress, type PaletteCommand } from "./bindings.ts";
import { type Draft, writeDraft } from "./chatEditor.ts";
import { useInputState } from "./inputState.ts";
import { cells, fitLine, type Line, seg } from "./line.ts";

/** A command as this list offers it. */
type SlashCommand = PaletteCommand & { readonly slash: string };

interface SlashOptions {
  /** Whether the composer holds a Message that can be edited now, as drawn. */
  readonly enabled: boolean;
  /** Whether it still does, as the keys read since have left it. */
  readonly enabledNow: () => boolean;
  /** The draft as drawn, and as the keys read since have left it. */
  readonly draft: Draft;
  readonly current: () => Draft;
  readonly edit: (change: (draft: Draft) => Draft) => void;
  /** The commands that apply now. */
  readonly commands: () => readonly PaletteCommand[];
  readonly run: (command: PaletteCommand) => void;
}

/** What follows the slash of a draft that is only a `/name`, or null for any other text. */
const queryOf = ({ text }: Draft) => /^\/(\S*)$/.exec(text)?.[1] ?? null;

/** Those whose name starts with the query, then those another word for which does. */
const matching = (commands: readonly PaletteCommand[], query: string) => {
  const named = commands.filter((each): each is SlashCommand => each.slash !== undefined);
  const byName = named.filter(({ slash }) => slash.startsWith(query));
  const byAlias = named.filter(
    (each) => !byName.includes(each) && each.aliases.some((alias) => alias.startsWith(query)),
  );
  return [...byName, ...byAlias];
};

export const useSlash = (options: SlashOptions) => {
  const { enabled, enabledNow, draft, current, edit, commands, run } = options;
  /** Closed with Esc, until the draft no longer starts with a slash. */
  const [dismissed, dismiss, dismissedNow] = useInputState(false);
  /** The row the user moved to, and the query it was listed for. */
  const [choice, choose, choiceNow] = useInputState<{
    readonly query: string;
    readonly slash: string;
  } | null>(null);

  const listFor = (d: Draft, picked: typeof choice) => {
    const query = queryOf(d);
    if (query === null) return null;
    const items = matching(commands(), query);
    const at = items.findIndex(({ slash }) => picked?.query === query && slash === picked.slash);
    const exact = items.find(({ slash }) => slash === query);
    return { query, items, index: Math.max(0, at), runs: at < 0 ? exact : items[at] };
  };
  const listNow = () => (enabled && enabledNow() ? listFor(current(), choiceNow.current) : null);
  const start = (command: SlashCommand) => {
    edit((d) => writeDraft(d, ""));
    choose(null);
    dismiss(false);
    run(command);
  };

  return {
    /** Follow the draft after a change to it. */
    track: () => {
      if (dismissedNow.current && !current().text.startsWith("/")) dismiss(false);
      // Text typed again is not chosen again.
      if (choiceNow.current && choiceNow.current.query !== queryOf(current())) choose(null);
    },
    /** Whether the key was the list's. Enter is not: Chat decides first if it can send. */
    onKey: (key: Key) => {
      if (key.eventType === "release" || dismissedNow.current) return false;
      const list = listNow();
      if (!list?.items.length) return false;
      if (key.escape) {
        dismiss(true);
        choose(null);
        return true;
      }
      if (key.shift || key.ctrl || key.meta) return false;
      const { query, items, index } = list;
      if (key.upArrow || key.downArrow) {
        const next = items[(index + (key.upArrow ? -1 : 1) + items.length) % items.length]!;
        choose({ query, slash: next.slash });
        return true;
      }
      if (!key.tab) return false;
      if (deliberatePress(key)) edit((d) => writeDraft(d, "/" + items[index]!.slash));
      return true;
    },
    /** Runs what Enter means for the draft. False leaves the draft to be sent. */
    submit: () => {
      const command = listNow()?.runs;
      if (command) start(command);
      return command !== undefined;
    },
    /** The rows over the conversation's last ones, or null while it is closed. */
    view: (width: number, room: number) => {
      const list = enabled && !dismissed ? listFor(draft, choice) : null;
      if (!list?.items.length) return null;
      const { query, items, index, runs } = list;
      const height = Math.max(1, Math.min(room, items.length));
      const top = Math.max(0, index - height + 1);
      const widest = Math.max(...items.map(({ slash }) => cells(slash)));
      const lines = items.slice(top, top + height).map(({ slash, title }, i): Line => {
        const selected = top + i === index;
        return fitLine(
          [
            seg(selected ? "› " : "  ", "action", true),
            seg("/" + slash, "text", selected),
            seg(" ".repeat(widest - cells(slash) + 2)),
            seg(title, "muted"),
          ],
          width,
          { ellipsis: true },
        ).map((part) => ({ ...part, tint: selected ? "selection" : "hover" }));
      });
      return {
        lines,
        hints: [
          runs ? "↵ run" : "↵ send",
          ...(items[index]!.slash === query ? [] : ["Tab complete"]),
          "Esc close",
        ],
        /** A click on a drawn row, counted from the first. */
        click: (line: number) => {
          const item = items[top + line];
          const now = listNow();
          const same = now?.query === query && now.items.find(({ id }) => id === item?.id);
          if (same) start(same);
        },
      };
    },
  };
};
