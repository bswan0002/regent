/**
 * Hover in `regent tui` (#788): the clickable element under the mouse pointer, which the app
 * styles in the theme's `hover` role, apart from the selection. Hover never moves the selection.
 *
 * The app works out the target from a motion report with the same position mapping its clicks
 * use, then steps the hover here. A step that lands on the same target, in the same layout,
 * returns the hover it was given, so the app sets no state and draws nothing for motion within
 * one target. Terminals report nothing when the pointer leaves the window, so a hover holds only
 * for the layout it was found in: once the screen under it scrolls, switches view, or opens or
 * closes the menu, it is no longer shown.
 */
import type { HeaderView } from "./header.ts";

/** What the pointer is over: a header tab, the palette's hint, a list line, or a menu item. */
export type HoverTarget =
  | { readonly kind: "tab"; readonly view: HeaderView }
  | { readonly kind: "palette" }
  | { readonly kind: "line"; readonly key: string }
  | { readonly kind: "menu"; readonly box: "main" | "sub"; readonly index: number };

/** A target, and the layout it was found in (`layoutKey` in the app). */
export interface Hover {
  readonly target: HoverTarget;
  readonly layout: string;
}

const sameTarget = (a: HoverTarget, b: HoverTarget): boolean => {
  switch (a.kind) {
    case "tab":
      return b.kind === "tab" && a.view === b.view;
    case "palette":
      return b.kind === "palette";
    case "line":
      return b.kind === "line" && a.key === b.key;
    case "menu":
      return b.kind === "menu" && a.box === b.box && a.index === b.index;
  }
};

/**
 * The hover after the pointer moves onto `target` (null over nothing clickable) in `layout`:
 * `before` itself while that is the same target in the same layout.
 */
export const hoverStep = (
  before: Hover | null,
  target: HoverTarget | null,
  layout: string,
): Hover | null => {
  if (target === null) return null;
  if (before !== null && before.layout === layout && sameTarget(before.target, target)) {
    return before;
  }
  return { target, layout };
};

/** The target to style in `layout`: none once the layout has changed under the hover. */
export const shownHover = (hover: Hover | null, layout: string): HoverTarget | null =>
  hover !== null && hover.layout === layout ? hover.target : null;
