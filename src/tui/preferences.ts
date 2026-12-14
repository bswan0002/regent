/** What Settings offers (#898): each preference once, for its row, its palette entry and its values. */
import type { TuiPreferenceKey, TuiPreferences } from "../config/editSettings.ts";

interface PreferenceOf<K extends TuiPreferenceKey> {
  readonly key: K;
  readonly title: string;
  readonly about: string;
  /** Other words that find it. */
  readonly aliases: ReadonlyArray<string>;
  readonly values: ReadonlyArray<{ readonly value: TuiPreferences[K]; readonly label: string }>;
}

const preference = <K extends TuiPreferenceKey>(each: PreferenceOf<K>) => ({
  ...each,
  labelIn: (now: TuiPreferences) =>
    each.values.find(({ value }) => value === now[each.key])?.label ?? "",
  /** The value `by` places on, around the ends. */
  after: (now: TuiPreferences, by: 1 | -1): TuiPreferences[K] => {
    const at = each.values.findIndex(({ value }) => value === now[each.key]);
    return each.values[(at + by + each.values.length) % each.values.length]!.value;
  },
});

export const PREFERENCES = [
  preference({
    key: "open",
    title: "Enter opens",
    about: "What Enter does on a Thread or its Inbox item.",
    aliases: ["enter key", "return key"],
    values: [
      { value: "chat", label: "Chat" },
      { value: "attach", label: "Attach" },
    ],
  }),
  preference({
    key: "click",
    title: "Click",
    about: "What a click on a Thread or its Inbox item does.",
    aliases: ["mouse click"],
    values: [
      { value: undefined, label: "Follow Enter" },
      { value: "chat", label: "Chat" },
      { value: "attach", label: "Attach" },
      { value: "select", label: "Select" },
    ],
  }),
  preference({
    key: "hints",
    title: "Shortcut hints",
    about: "Reminders of keys on each screen. Ctrl+P works without them.",
    aliases: ["footer", "reminders", "ctrl+p commands"],
    values: [
      { value: true, label: "On" },
      { value: false, label: "Off" },
    ],
  }),
] as const;

export type Preference = (typeof PREFERENCES)[number];
