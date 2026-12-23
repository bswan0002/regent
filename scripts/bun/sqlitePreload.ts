/**
 * Points plain Bun at the SQLite regent ships, as `bin/regent.compiled.ts` does in the executable:
 * `BUN_OPTIONS="--preload=<this file>" REGENT_SQLITE_LIB=<libsqlite3.dylib> bun bin/regent.ts`.
 * The benchmark and `scripts/bun/test.sh` use it; every Bun they start inherits both variables.
 */
import { Database } from "bun:sqlite";

const library = process.env["REGENT_SQLITE_LIB"];
// Does nothing off macOS, where Bun carries its own SQLite.
if (library) Database.setCustomSQLite(library);
