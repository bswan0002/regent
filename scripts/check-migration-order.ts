/**
 * Fails when this tree adds a migration numbered at or below the highest migration on main
 * (#455). effect's Migrator runs only ids above the highest one a database recorded, so a
 * migration merged below one that already ran is skipped without an error.
 *
 * `node scripts/check-migration-order.ts [base]` compares src/daemon/migrations.ts with the
 * base's copy: `origin/main` by default. CI passes `HEAD^1`: on a pull request's merge commit
 * that is main, and on a push to main it is main before the push.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A repo script, not part of the CLI; plain Node keeps it short.
// @effect-diagnostics globalConsole:off -- Its only output is what failed, for whoever ran it.
import * as NodeChildProcess from "node:child_process";
import { migrations } from "../src/daemon/migrations.ts";

const MANIFEST = "src/daemon/migrations.ts";

const idOf = (key: string) => Number(key.split("_")[0]);

/** The keys of the `migrations` record in the manifest's source, in order. */
export const manifestKeys = (source: string): ReadonlyArray<string> => {
  const record = source.slice(source.indexOf("export const migrations = {"));
  return [...record.matchAll(/^\s*"(\d+_\w+)":/gm)].map((match) => match[1]!);
};

/** A message for each migration in `head`, but not `base`, numbered at or below `base`'s highest. */
export const misnumbered = (
  base: ReadonlyArray<string>,
  head: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const baseHead = Math.max(0, ...base.map(idOf));
  const known = new Set(base);
  return head
    .filter((key) => !known.has(key) && idOf(key) <= baseHead)
    .map(
      (key) =>
        `${MANIFEST} adds ${key}, but main already has migrations up to ${baseHead}, so a database that ran ${baseHead} never runs it. Renumber it above ${baseHead}.`,
    );
};

const main = () => {
  const base = process.argv[2] ?? "origin/main";
  const baseSource = NodeChildProcess.execFileSync("git", ["show", `${base}:${MANIFEST}`], {
    encoding: "utf8",
  });
  const baseKeys = manifestKeys(baseSource);
  if (baseKeys.length === 0) throw new Error(`Found no migrations in ${base}:${MANIFEST}.`);
  const problems = misnumbered(baseKeys, Object.keys(migrations));
  if (problems.length === 0) return;
  console.error(problems.join("\n"));
  process.exitCode = 1;
};

if (import.meta.main) main();
