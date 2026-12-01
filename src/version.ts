/**
 * Plain `x.y.z` versions, as CLIs print them. `regent doctor` and the wt preset's git check
 * share these. See `src/doctor/doctor.ts` for the t3code prior art.
 */

/** The first `x.y.z` in a CLI's output, as t3code's `parseGenericCliVersion`. */
export const parseVersion = (output: string): string | undefined =>
  /\bv?(\d+\.\d+\.\d+)\b/.exec(output)?.[1];

/** Negative when `a` is older. Compares `major.minor.patch`; a missing part counts as 0. */
export const compareVersions = (a: string, b: string): number => {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (partsA[index] ?? 0) - (partsB[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};
