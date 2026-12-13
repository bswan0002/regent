/**
 * Where the Fleet's tree is scrolled to (#868), apart from its selection. The wheel and the page
 * keys move the view and leave the selection, so it can be out of sight. As t3code's sidebar does
 * (`apps/web/src/components/sidebar/routeReveal.ts`, commit 73c1866), only choosing a row brings
 * the view to it: a live update never does.
 */
import type { Thumb } from "./body.ts";

export interface TreeScroll {
  /** The rows' keys as last drawn, from `hoverKeyOf`. */
  readonly keys: ReadonlyArray<string>;
  readonly first: number;
  /** The view keeps the selection in sight: from when the user chooses a row until they scroll. */
  readonly follows: boolean;
}

export const topOfTree: TreeScroll = { keys: [], first: 0, follows: true };

interface Tree {
  readonly keys: ReadonlyArray<string>;
  /** The rows the list has room for. */
  readonly height: number;
  /** The selected row, or null when the row the user chose has left the tree. */
  readonly selected: number | null;
}

/**
 * A pane too short for any list row measures the list at 0 rows. That counts as one row here:
 * with none, no first row holds the selection, so each render would move it and set it again,
 * until React stops the loop with "Too many re-renders".
 */
const atLeastOne = (height: number) => Math.max(1, height);

/** `first`, but never so far down that rows go unused. */
const clamp = (first: number, height: number, count: number) =>
  Math.max(0, Math.min(first, count - atLeastOne(height)));

/** The first row shown: `last` unless the selection has left the `height` rows shown from it. */
export const firstShownFor = (
  last: number,
  selected: number,
  height: number,
  count: number,
): number => {
  const lowest = selected - atLeastOne(height) + 1;
  return Math.max(0, Math.min(selected, Math.max(lowest, clamp(last, height, count))));
};

/** The first row shown before, or the next one still in the tree. At the top, the top. */
const held = (was: TreeScroll, keys: ReadonlyArray<string>) => {
  if (was.first === 0 || was.keys === keys) return was.first;
  const at = new Map(keys.map((key, index) => [key, index]));
  for (const key of was.keys.slice(was.first)) {
    const index = at.get(key);
    if (index !== undefined) return index;
  }
  return was.first;
};

/** The scroll over the tree as it is now: `was` itself when nothing about it changed. */
export const placeScroll = (was: TreeScroll, tree: Tree): TreeScroll => {
  const { keys, height, selected } = tree;
  if (keys.length === 0) return was;
  const last = held(was, keys);
  const first =
    was.follows && selected !== null
      ? firstShownFor(last, selected, height, keys.length)
      : clamp(last, height, keys.length);
  return keys === was.keys && first === was.first ? was : { ...was, keys, first };
};

/** The view moved by `by` rows. The user is reading there, so it stops following the selection. */
export const scrollTree = (was: TreeScroll, tree: Tree, by: number): TreeScroll => {
  const placed = placeScroll(was, tree);
  const first = clamp(placed.first + by, tree.height, tree.keys.length);
  return first === placed.first ? placed : { ...placed, first, follows: false };
};

/** The list's lines that mark how far down `count` rows the view is, or null when all show. */
export const scrollThumb = (first: number, height: number, count: number): Thumb | null => {
  if (height < 2 || count <= height) return null;
  const size = Math.max(1, Math.round((height * height) / count));
  const last = count - height;
  const room = height - size;
  const at = Math.round((first * room) / last);
  // It touches an end only when the view does, so one row out of sight still shows.
  const from = first <= 0 ? 0 : first >= last ? room : Math.max(1, Math.min(room - 1, at));
  return { from, to: from + size };
};
