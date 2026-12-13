/**
 * Where the Fleet's tree is scrolled to (#868), apart from its selection. The wheel and the page
 * keys move the view and leave the selection, so it can be out of sight. As t3code's sidebar does
 * (`apps/web/src/components/sidebar/routeReveal.ts`, commit 73c1866), only choosing a row brings
 * the view to it: a live update never does.
 */

export interface TreeScroll {
  /** The rows' keys as last drawn, from `hoverKeyOf`. */
  readonly keys: ReadonlyArray<string>;
  /** The first row shown. */
  readonly first: number;
  /** The view keeps the selection in sight, until the user scrolls it out. */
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
 * A pane too short for any row measures the list at 0 rows. That counts as one: with none, no
 * first row holds the selection, so each render would move it and set it again, until React stops
 * the loop with "Too many re-renders".
 */
const shownRows = (height: number) => Math.max(1, height);

const clamp = (first: number, { keys, height }: Tree) =>
  Math.max(0, Math.min(first, keys.length - shownRows(height)));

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

export const inSight = (first: number, height: number, row: number) =>
  row >= first && row < first + shownRows(height);

/** The scroll over the tree as it is now: `was` itself when nothing about it changed. */
export const placeScroll = (was: TreeScroll, tree: Tree): TreeScroll => {
  const { keys, height, selected } = tree;
  if (keys.length === 0) return was;
  let first = clamp(held(was, keys), tree);
  if (was.follows && selected !== null)
    first = Math.min(selected, Math.max(first, selected - shownRows(height) + 1));
  return keys === was.keys && first === was.first ? was : { keys, first, follows: was.follows };
};

/** The view moved by `by` rows. It follows the selection on only while that is still in sight. */
export const scrollTree = (was: TreeScroll, tree: Tree, by: number): TreeScroll => {
  const placed = placeScroll(was, tree);
  const first = clamp(placed.first + by, tree);
  if (first === placed.first) return placed;
  const follows = tree.selected !== null && inSight(first, tree.height, tree.selected);
  return { ...placed, first, follows };
};

/** The list's lines that mark how far down `count` rows the view is, or null when all show. */
export const scrollThumb = (first: number, height: number, count: number) => {
  if (height < 2 || count <= height) return null;
  const size = Math.max(1, Math.round((height * height) / count));
  const last = count - height;
  const room = height - size;
  const at = Math.round((first * room) / last);
  // It touches an end only when the view does, so one row out of sight still shows.
  const from = first <= 0 ? 0 : first >= last ? room : Math.max(1, Math.min(room - 1, at));
  return { from, to: from + size };
};
