/**
 * The Fleet view's context menu (#782): right-click a Thread's row, or press `m` on it, for what
 * the user can do to that Thread. Items show only where they apply, and **Open in ▸** opens a
 * submenu of the named layouts (`../attach/Layout.ts`), which attach the Thread through that
 * layout once.
 *
 * The menu is a model and its geometry, kept apart from the app: the app draws the boxes this
 * module places, and reads clicks against the same boxes, so what is drawn is what is hit.
 */
import { Box } from "ink";
import { createElement as h, Fragment, type ReactElement } from "react";
import { isInPlay, isLive, isSettled } from "../fleet/scope.ts";
import type { FleetThread } from "./fleetModel.ts";
import { cells, padCells, seg, TextLine } from "./line.ts";

/** What a menu item does to its Thread. */
export type MenuAction =
  | { readonly kind: "chat" }
  | { readonly kind: "open" }
  | { readonly kind: "open-in"; readonly layout: string }
  | { readonly kind: "peek" }
  | { readonly kind: "settle" }
  | { readonly kind: "unsettle" }
  | { readonly kind: "refresh-pull-requests" }
  | { readonly kind: "archive" };

/** An item: an action, or a submenu of them. */
export type MenuItem =
  | { readonly label: string; readonly action: MenuAction }
  | { readonly label: string; readonly submenu: ReadonlyArray<MenuItem> };

/** The label of the item that opens the layouts' submenu. */
const OPEN_IN = "Open in";

/**
 * The Thread's items, in order, each only where it applies: Open (Focus when attached), Open in ▸
 * while it is not attached, Peek, Settle or Unsettle, Refresh pull requests on the owner of an
 * isolated workspace (#798), and Archive. An archived Thread can only be peeked at.
 */
export const menuItems = (
  thread: FleetThread,
  layouts: ReadonlyArray<string>,
  chat = false,
): ReadonlyArray<MenuItem> => {
  const conversation: MenuItem[] = chat ? [{ label: "Chat", action: { kind: "chat" } }] : [];
  if (!isLive(thread)) return [...conversation, { label: "Peek", action: { kind: "peek" } }];
  const attached = thread.mode === "attached";
  return [
    ...conversation,
    { label: attached ? "Focus" : chat ? "Attach" : "Open", action: { kind: "open" } },
    ...(attached || layouts.length === 0
      ? []
      : [
          {
            label: OPEN_IN,
            submenu: layouts.map((layout) => ({
              label: layout,
              action: { kind: "open-in", layout } as const,
            })),
          },
        ]),
    { label: "Peek", action: { kind: "peek" } },
    ...(isInPlay(thread) ? [{ label: "Settle", action: { kind: "settle" } } as const] : []),
    ...(isSettled(thread) ? [{ label: "Unsettle", action: { kind: "unsettle" } } as const] : []),
    ...(thread.workspace.provider === "shared"
      ? []
      : [{ label: "Refresh pull requests", action: { kind: "refresh-pull-requests" } } as const]),
    { label: "Archive…", action: { kind: "archive" } },
  ];
};

/** An open menu. Its items are read again at each render, from the Thread as the fleet has it. */
export interface Menu {
  readonly threadId: string;
  /** The named layouts **Open in ▸** lists, read from config when the menu opened. */
  readonly layouts: ReadonlyArray<string>;
  /** Where it opened: the click's 1-based cell, or beside the selected row. */
  readonly anchor: { readonly column: number; readonly row: number };
  /** The item selected in the menu. */
  readonly index: number;
  /** The item selected in the open submenu, or null with none open. */
  readonly sub: number | null;
}

/** A box on the screen: 0-based cells, its border included. */
export interface MenuBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  /** The items shown: those from `first` that fit on the screen. */
  readonly items: ReadonlyArray<MenuItem>;
  /** The index, among all its items, of the first shown. */
  readonly first: number;
  /** The item selected in it, among those shown, or null. */
  readonly selected: number | null;
}

/** The item under the pointer (#788): its box, and its index among all that box's items. */
export interface MenuHover {
  readonly box: "main" | "sub";
  readonly index: number;
}

const height = (box: Pick<MenuBox, "items">) => box.items.length + 2;

const hasSubmenu = (items: ReadonlyArray<MenuItem>) => items.some((item) => "submenu" in item);

/** `│ label ▸ │`: the widest label, a space each side, and room for a submenu's mark. */
const widthOf = (items: ReadonlyArray<MenuItem>) =>
  Math.max(...items.map((item) => cells(item.label))) + (hasSubmenu(items) ? 6 : 4);

/** `at`, moved back so `size` cells from it fit in `room`, and never before 0. */
const fit = (at: number, size: number, room: number) => Math.max(0, Math.min(at, room - size));

/**
 * The items a box of at most `rows` screen rows shows, its border included: all that fit, from
 * the first that keeps `selected` in sight.
 */
const shownOf = (items: ReadonlyArray<MenuItem>, selected: number, rows: number) => {
  const room = Math.max(1, rows - 2);
  const first = Math.max(0, Math.min(selected - room + 1, items.length - room));
  return {
    items: items.slice(first, first + room),
    first,
    selected: selected - first,
  };
};

/**
 * Where the menu and its open submenu are drawn on a screen of `columns` by `rows`: the menu at
 * its anchor, moved to stay on the screen; the submenu beside the item that opens it, on the
 * right unless only the left has room.
 */
export const menuBoxes = (
  menu: Menu,
  items: ReadonlyArray<MenuItem>,
  screen: { readonly columns: number; readonly rows: number },
): { readonly main: MenuBox; readonly sub: MenuBox | null } => {
  const width = widthOf(items);
  const shown = shownOf(items, menu.index, screen.rows);
  const main: MenuBox = {
    left: fit(menu.anchor.column - 1, width, screen.columns),
    top: fit(menu.anchor.row - 1, shown.items.length + 2, screen.rows),
    width,
    ...shown,
  };
  const opener = items[menu.index];
  if (menu.sub === null || opener === undefined || !("submenu" in opener)) {
    return { main, sub: null };
  }
  const subItems = opener.submenu;
  const subWidth = widthOf(subItems);
  const right = main.left + main.width;
  const left = right + subWidth <= screen.columns ? right : Math.max(0, main.left - subWidth);
  const subShown = shownOf(subItems, menu.sub, screen.rows);
  return {
    main,
    sub: {
      left,
      top: fit(main.top + menu.index - main.first, subShown.items.length + 2, screen.rows),
      width: subWidth,
      ...subShown,
    },
  };
};

/** What a click at a 1-based cell lands on: an item of a box, a box's border, or neither. */
export type MenuHit =
  | { readonly box: "main" | "sub"; readonly index: number }
  | { readonly box: "main" | "sub"; readonly index: null }
  | undefined;

export const menuHit = (
  boxes: { readonly main: MenuBox; readonly sub: MenuBox | null },
  column: number,
  row: number,
): MenuHit => {
  const x = column - 1;
  const y = row - 1;
  // The submenu is drawn over the menu, so it is hit first.
  for (const [name, box] of [
    ["sub", boxes.sub],
    ["main", boxes.main],
  ] as const) {
    if (box === null) continue;
    if (x < box.left || x >= box.left + box.width) continue;
    if (y < box.top || y >= box.top + height(box)) continue;
    const index = y - box.top - 1;
    return {
      box: name,
      index: index >= 0 && index < box.items.length ? box.first + index : null,
    };
  }
  return undefined;
};

/** A key the menu reads. */
export type MenuKey = "up" | "down" | "into" | "back" | "choose";

/** What a key does to the menu: the menu after it, null once closed, and what to run. */
export interface MenuStep {
  readonly menu: Menu | null;
  readonly run?: MenuAction;
}

const clampTo = (at: number, count: number) => Math.min(count - 1, Math.max(0, at));

/**
 * Moves through the menu: up and down move in the open submenu or the menu; into opens the
 * selected item's submenu; back closes the submenu; choose runs the selected item, or opens its
 * submenu.
 */
export const menuKey = (menu: Menu, items: ReadonlyArray<MenuItem>, key: MenuKey): MenuStep => {
  const opener = items[menu.index];
  const subItems = opener !== undefined && "submenu" in opener ? opener.submenu : undefined;
  switch (key) {
    case "up":
    case "down": {
      const by = key === "up" ? -1 : 1;
      if (menu.sub !== null && subItems !== undefined) {
        return { menu: { ...menu, sub: clampTo(menu.sub + by, subItems.length) } };
      }
      return { menu: { ...menu, index: clampTo(menu.index + by, items.length), sub: null } };
    }
    case "into":
      return { menu: subItems === undefined ? menu : { ...menu, sub: menu.sub ?? 0 } };
    case "back":
      return { menu: { ...menu, sub: null } };
    case "choose": {
      if (subItems !== undefined) {
        if (menu.sub === null) return { menu: { ...menu, sub: 0 } };
        const item = subItems[menu.sub];
        return item !== undefined && "action" in item ? { menu: null, run: item.action } : { menu };
      }
      return opener !== undefined && "action" in opener
        ? { menu: null, run: opener.action }
        : { menu };
    }
  }
};

/**
 * What a click does to the menu: an item runs, or opens its submenu; the border keeps the menu
 * as it is; anywhere else closes it.
 */
export const menuClick = (menu: Menu, items: ReadonlyArray<MenuItem>, hit: MenuHit): MenuStep => {
  if (hit === undefined) return { menu: null };
  if (hit.index === null) return { menu };
  if (hit.box === "sub") return menuKey({ ...menu, sub: hit.index }, items, "choose");
  const item = items[hit.index];
  if (item !== undefined && "submenu" in item)
    return { menu: { ...menu, index: hit.index, sub: 0 } };
  return menuKey({ ...menu, index: hit.index, sub: null }, items, "choose");
};

/** One box: a rounded border, and its items, the selected one tinted, and the hovered one fainter. */
const MenuBoxView = ({
  box,
  hovered,
}: {
  readonly box: MenuBox;
  /** The index, among all the box's items, of the one under the pointer. */
  readonly hovered: number | null;
}): ReactElement => {
  const inner = box.width - 2;
  const marks = hasSubmenu(box.items);
  const rows = [
    h(TextLine, { key: "top", line: [seg(`╭${"─".repeat(inner)}╮`, "muted")], width: box.width }),
    ...box.items.map((item, at) => {
      const mark = "submenu" in item ? "▸ " : marks ? "  " : " ";
      const label = padCells(` ${item.label}`, inner - cells(mark)) + mark;
      const selected = at === box.selected;
      const style = selected
        ? { role: "selection" as const, bold: true }
        : box.first + at === hovered
          ? { role: "hover" as const }
          : {};
      return h(TextLine, {
        key: at,
        line: [seg("│", "muted"), { text: label, ...style }, seg("│", "muted")],
        width: box.width,
      });
    }),
    h(TextLine, {
      key: "bottom",
      line: [seg(`╰${"─".repeat(inner)}╯`, "muted")],
      width: box.width,
    }),
  ];
  return h(
    Box,
    {
      position: "absolute",
      top: box.top,
      left: box.left,
      width: box.width,
      flexDirection: "column",
    },
    ...rows,
  );
};

/** The menu and its open submenu, drawn over the frame. */
export const MenuView = ({
  boxes,
  hovered,
}: {
  readonly boxes: { readonly main: MenuBox; readonly sub: MenuBox | null };
  readonly hovered: MenuHover | null;
}): ReactElement => {
  const hoveredIndexIn = (box: MenuHover["box"]) => (hovered?.box === box ? hovered.index : null);
  return h(
    Fragment,
    {},
    h(MenuBoxView, { key: "main", box: boxes.main, hovered: hoveredIndexIn("main") }),
    boxes.sub === null
      ? null
      : h(MenuBoxView, { key: "sub", box: boxes.sub, hovered: hoveredIndexIn("sub") }),
  );
};
