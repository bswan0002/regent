/** The one export of `bun:sqlite` regent uses. `@types/bun` would retype Node's globals too. */
declare module "bun:sqlite" {
  export const Database: { setCustomSQLite(path: string): boolean };
}
