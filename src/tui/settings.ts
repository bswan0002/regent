/**
 * Settings (#898): the preferences of the TUI over the dimmed screen, each changed and saved at
 * once. It follows OpenCode's `dialog-config.tsx`: Enter takes the next value, ← and → go either
 * way, and what a row does is said under the list. Unlike OpenCode's it has no search of its own:
 * the palette finds a preference and opens it here.
 */
import type { Key } from "ink";
import { createElement as h } from "react";
import type { SavedPreference, TuiPreferenceKey, TuiPreferences } from "../config/editSettings.ts";
import { deliberatePress } from "./bindings.ts";
import { oneLine } from "./chatFrame.ts";
import { contentRowAt, dialogBox, DialogView, framedLines, type Screen } from "./dialog.ts";
import { useInputState } from "./inputState.ts";
import { breakingWords, cells, fitLine, type Line, seg, wrapLine } from "./line.ts";
import type { MouseHandlers } from "./mouse.ts";
import { type Preference, PREFERENCES } from "./preferences.ts";

interface SettingsState {
  readonly selected: TuiPreferenceKey;
  /** Why the last change was not saved. */
  readonly notice: string | null;
}

/** Below this, a value goes under its name. */
const ONE_LINE_FROM = 30;
/** The most rows that say why a change was not saved. */
const NOTICE_ROWS = 5;

const rowLines = (
  preference: Preference,
  now: TuiPreferences,
  width: number,
  tint: "selection" | "hover" | undefined,
): ReadonlyArray<Line> => {
  const label = preference.labelIn(now);
  const value: Line =
    cells(label) + 4 > width
      ? [seg(label, tint === "selection" ? "text" : "muted")]
      : tint === "selection"
        ? [seg("‹ ", "action"), seg(label), seg(" ›", "action")]
        : [seg(`  ${label}  `, "muted")];
  const title = [seg(preference.title)];
  const lines =
    width < ONE_LINE_FROM
      ? [title, value]
      : [[...fitLine(title, width - cells(value), { ellipsis: true }), ...value]];
  return lines.map((line) =>
    tint
      ? fitLine(line, width).map((part) => ({
          ...part,
          tint,
          ...(tint === "selection" ? { bold: true } : {}),
        }))
      : line,
  );
};

const footerLine = (width: number): Line => {
  const forms = [["⏎ next", "←→ change", "esc back"], ["←→ change", "esc back"], ["esc back"]];
  const fits = forms.find((hints) => cells(hints.join("  ")) <= width) ?? ["esc"];
  return fits.flatMap((hint, at) => {
    const [key = "", ...words] = hint.split(" ");
    return [
      seg(`${at ? "  " : ""}${key}`),
      seg(words.length ? ` ${words.join(" ")}` : "", "muted"),
    ];
  });
};

const settingsDialog = (
  now: TuiPreferences,
  { selected, notice }: SettingsState,
  screen: Screen,
  hovered: TuiPreferenceKey | null,
) => {
  const { inner, room: most } = dialogBox(screen);
  const wrapped = (text: string, role: "err" | "muted") =>
    wrapLine(breakingWords([seg(text, role)], inner), inner);
  const listed = PREFERENCES.flatMap((preference) => {
    const { key } = preference;
    const tint = key === selected ? "selection" : key === hovered ? "hover" : undefined;
    return rowLines(preference, now, inner, tint).map((line) => ({ key, line }));
  });
  // As tall for every row, so that moving the selection moves nothing else.
  const abouts = PREFERENCES.map(({ key, about }) => ({ key, lines: wrapped(about, "muted") }));
  const tallest = Math.max(...abouts.map(({ lines }) => lines.length));
  const about = abouts.find(({ key }) => key === selected)!.lines;
  const roomy = most >= listed.length + tallest + 3;
  const footed = most >= listed.length + 1 + (notice ? 1 : 0);
  // An error comes before the footer, and is never left out.
  const spare = Math.max(1, most - (footed ? 1 : 0) - (roomy ? 2 : 0) - listed.length);
  const said = notice
    ? wrapped(oneLine(notice), "err").slice(0, Math.min(NOTICE_ROWS, spare))
    : roomy
      ? about
      : [];
  const filled = Array.from({ length: roomy ? Math.max(0, tallest - said.length) : 0 }, () => []);
  const note: ReadonlyArray<Line> = [...said, ...filled];
  const around = note.length + (footed ? 1 : 0) + (roomy ? 2 : 0);
  const height = Math.max(1, Math.min(listed.length, most - around));
  const at = listed.findIndex(({ key }) => key === selected);
  const last = Math.max(0, Math.min(at, listed.length - height));
  // The first row shown is a name, never the value of one out of sight.
  const first = listed.findIndex(({ key }, row) => row >= last && key !== listed[row - 1]?.key);
  const list = listed.slice(first, first + height);
  const content = [
    ...list.map(({ line }) => line),
    ...(roomy ? [[]] : []),
    ...note,
    ...(roomy ? [[]] : []),
    ...(footed ? [footerLine(inner)] : []),
  ];
  const box = dialogBox(screen, content.length);
  return { box, lines: framedLines(box, "Settings", content), keys: list.map(({ key }) => key) };
};

interface SettingsOptions {
  readonly screen: Screen;
  /** The preferences as they are now, saved or just read. */
  readonly read: () => TuiPreferences;
  /** Reads them again as Settings opens, or says why the file cannot be used. */
  readonly refresh: () => string | null;
  readonly save: <K extends TuiPreferenceKey>(
    key: K,
    shown: TuiPreferences[K],
    next: TuiPreferences[K],
  ) => SavedPreference["problem"];
  /** The user left it, by any way but Ctrl+P. */
  readonly dismissed: () => void;
}

export const useSettings = ({ screen, read, refresh, save, dismissed }: SettingsOptions) => {
  const [shown, set, latest] = useInputState<SettingsState | null>(null);
  const [hovered, setHovered] = useInputState<TuiPreferenceKey | null>(null);
  // Counts openings and closings, as both in one read leave `shown` as it was.
  const [turns, setTurns, latestTurns] = useInputState(0);
  const turn = (to: SettingsState | null) => {
    setHovered(null);
    setTurns(latestTurns.current + 1);
    set(to);
  };
  const turned = () => latestTurns.current !== turns;
  const dismiss = () => {
    turn(null);
    dismissed();
  };
  const change = (key: TuiPreferenceKey, by: 1 | -1) => {
    const now = read();
    const changed = <K extends TuiPreferenceKey>(preference: {
      readonly key: K;
      readonly after: (now: TuiPreferences, by: 1 | -1) => TuiPreferences[K];
    }) => save(preference.key, now[preference.key], preference.after(now, by));
    const preference = PREFERENCES.find((each) => each.key === key)!;
    set({ selected: key, notice: changed(preference as Parameters<typeof changed>[0]) });
  };
  const move = (by: number) => {
    const state = latest.current;
    if (!state) return;
    const at = PREFERENCES.findIndex(({ key }) => key === state.selected) + by;
    const { key } = PREFERENCES[Math.min(PREFERENCES.length - 1, Math.max(0, at))]!;
    if (key !== state.selected) set({ selected: key, notice: null });
  };
  const onInput = (input: string, key: Key) => {
    const state = latest.current;
    if (!state) return;
    if (key.escape) return dismiss();
    // Typed at the search, before the frame that shows what it would change.
    if (turned() || !deliberatePress(key)) return;
    if (key.upArrow || key.downArrow) return move(key.upArrow ? -1 : 1);
    if (key.leftArrow) return change(state.selected, -1);
    if (key.rightArrow || (key.return && !key.shift)) return change(state.selected, 1);
  };

  const dialog = shown && settingsDialog(read(), shown, screen, hovered);
  const hit = (at: { readonly column: number; readonly row: number }) => {
    const row = dialog ? contentRowAt(dialog.box, at) : undefined;
    return row === undefined ? undefined : (dialog!.keys[row] ?? null);
  };
  const mouse: MouseHandlers = {
    viewport: screen,
    onMotion: (at) => {
      const over = hit(at) ?? null;
      if (over !== hovered) setHovered(over);
    },
    onWheel: (direction) => move(direction),
    onClick: (at) => {
      // An earlier event in this read may have changed what is under the pointer.
      if (!dialog || latest.current !== shown || turned()) return;
      const over = hit(at);
      if (over === undefined) return dismiss();
      if (over && at.button === "left") change(over, 1);
    },
  };
  return {
    /** Whether the frame on the screen shows it. */
    shown: shown !== null,
    /** Whether it is open, as the latest key left it. */
    isOpen: () => latest.current !== null,
    /** Whether it opened or closed since that frame, so later input was typed at what is gone. */
    turned,
    show: (selected: TuiPreferenceKey = PREFERENCES[0].key) =>
      turn({ selected, notice: refresh() }),
    close: () => turn(null),
    onInput,
    mouse,
    view: dialog && h(DialogView, { key: "settings", box: dialog.box, lines: dialog.lines }),
  };
};
