/**
 * How a test finds a child's row on the band's screen: the row's start, from its indent to its
 * harness, with the dot an attached child has. The band's unit tests check the rows it draws
 * against this, and the live test (`test/claudeBand.live.test.ts`) reads the real screen with it,
 * so a change to the row's start fails a unit test in CI, not only the live test, which CI does
 * not run (#532).
 */
export const bandRow = (
  name: string,
  options: { readonly harness?: string; readonly attached?: boolean } = {},
): RegExp =>
  new RegExp(
    `^ *${options.attached === true ? "● " : ""}${name} ${options.harness ?? "claude"} `,
    "m",
  );
