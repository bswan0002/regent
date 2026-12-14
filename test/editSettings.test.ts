/** One key of a real `config.toml` is changed, and the rest is kept as it was written (#898). */
// @effect-diagnostics nodeBuiltinImport:off -- Writes and reads config files, links and modes in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { loadSettings } from "../src/config/Config.ts";
import { savePreference } from "../src/config/editSettings.ts";
import { tempStateDir } from "./harness.ts";

const config = Effect.map(tempStateDir, (dir) => {
  const file = NodePath.join(dir, "config.toml");
  return {
    dir,
    file,
    write: (text: string) => NodeFS.writeFileSync(file, text),
    read: () => NodeFS.readFileSync(file, "utf8"),
    names: () => NodeFS.readdirSync(dir),
  };
});

describe("saving one preference", () => {
  it.effect("changes only the value, and keeps comments, order, spacing and other keys", () =>
    Effect.gen(function* () {
      const { dir, write, read, names } = yield* config;
      const text = [
        "# mine",
        "wake_budget = 10   # few",
        "",
        "[tui] # screens",
        "# Enter",
        "open   =  'chat'  # not attach",
        'chat_enter = [ "on", # first',
        '  "two" ]',
        "[tui.colors]",
        'accent = "#ffffff"',
        "[layouts]",
        'wide = "wide.sh"',
        "",
      ].join("\r\n");
      write(text);
      expect(savePreference(dir, "open", "chat", "attach")).toMatchObject({
        problem: null,
        settings: { open: "attach", hints: true, colors: { accent: "#ffffff" } },
      });
      const opened = text.replace("'chat'", '"attach"');
      expect(read()).toBe(opened);
      expect(savePreference(dir, "hints", true, false).problem).toBeNull();
      const hinted = opened.replace('  "two" ]\r\n', '  "two" ]\r\nhints = false\r\n');
      expect(read()).toBe(hinted);
      // Following Enter removes the key, and its comment stays.
      expect(savePreference(dir, "click", undefined, "select").problem).toBeNull();
      expect(savePreference(dir, "click", "select", undefined).settings).not.toHaveProperty(
        "click",
      );
      expect(read()).toBe(hinted);
      write('[tui]\nclick = "select" # by hand\nopen = "chat"');
      expect(savePreference(dir, "click", "select", undefined).problem).toBeNull();
      expect(read()).toBe('[tui]\n# by hand\nopen = "chat"');
      expect(names()).toEqual(["config.toml"]);
    }).pipe(Effect.scoped),
  );

  it.effect("writes the key in the form the file has the table", () =>
    Effect.gen(function* () {
      const { dir, write, read } = yield* config;
      const edits: ReadonlyArray<readonly [string, string]> = [
        ["", "[tui]\nhints = false\n"],
        ["wake_budget = 3", "wake_budget = 3\n\n[tui]\nhints = false\n"],
        ["[tui]", "[tui]\nhints = false\n"],
        ["[tui]\n\n[layouts]\n", "[tui]\nhints = false\n\n[layouts]\n"],
        ["tui = {}\n", "tui = { hints = false }\n"],
        [
          'tui = { open = "attach" } # x\n[layouts]\n',
          'tui = { open = "attach", hints = false } # x\n[layouts]\n',
        ],
        [
          'tui.open = "attach"\nwake_budget = 3\n',
          'tui.open = "attach"\ntui.hints = false\nwake_budget = 3\n',
        ],
        ['["tui"]\n"hints" = true\n', '["tui"]\n"hints" = false\n'],
        [
          '[tui.colors]\naccent = "#ffffff"\n',
          '[tui.colors]\naccent = "#ffffff"\n\n[tui]\nhints = false\n',
        ],
        ['"tui".hints = true', '"tui".hints = false'],
      ];
      for (const [before, after] of edits) {
        write(before);
        expect(savePreference(dir, "hints", true, false).problem).toBeNull();
        expect(read()).toBe(after);
      }
      const removals: ReadonlyArray<readonly [string, string]> = [
        ['tui = { click = "chat" }\n', "tui = {  }\n"],
        ['tui = { click = "chat", hints = true }\n', "tui = { hints = true }\n"],
        ['tui = { hints = true, click = "chat" }\n', "tui = { hints = true }\n"],
        ['tui.click = "chat"\n', ""],
        // A comment between entries, and a comma after the last, as TOML 1.1 allows.
        ['tui = { click = "chat", # keep\n hints = true }\n', "tui = { # keep\n hints = true }\n"],
        ['tui = { hints = true, # keep\n click = "chat" }\n', "tui = { hints = true # keep\n }\n"],
        [
          'tui = { hints = true # keep\n , click = "chat", }\n',
          "tui = { hints = true # keep\n , }\n",
        ],
        ['tui = { click = "chat", }\n', "tui = { }\n"],
      ];
      for (const [before, after] of removals) {
        write(before);
        expect(savePreference(dir, "click", "chat", undefined).problem).toBeNull();
        expect(read()).toBe(after);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("makes the file when there is none, and keeps a link and the file's mode", () =>
    Effect.gen(function* () {
      const { dir, file, read } = yield* config;
      const fresh = NodePath.join(dir, "new", "regent");
      expect(savePreference(fresh, "open", "chat", "attach").problem).toBeNull();
      expect(loadSettings(fresh)).toMatchObject({ tui: { open: "attach" } });

      const dotfiles = NodePath.join(dir, "dotfiles");
      NodeFS.mkdirSync(dotfiles);
      const target = NodePath.join(dotfiles, "regent.toml");
      NodeFS.writeFileSync(target, "# linked\n");
      NodeFS.chmodSync(target, 0o600);
      NodeFS.symlinkSync("dotfiles/regent.toml", file);
      expect(savePreference(dir, "hints", true, false).problem).toBeNull();
      expect(NodeFS.readlinkSync(file)).toBe("dotfiles/regent.toml");
      expect(read()).toBe("# linked\n\n[tui]\nhints = false\n");
      expect(NodeFS.statSync(target).mode & 0o777).toBe(0o600);
      expect(NodeFS.readdirSync(dotfiles)).toEqual(["regent.toml"]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps an edit made elsewhere, and refuses to write over the same key", () =>
    Effect.gen(function* () {
      const { dir, write, read } = yield* config;
      write('wake_budget = 4\n[tui]\nopen = "attach"\n');
      expect(savePreference(dir, "open", "chat", "attach")).toMatchObject({
        problem: expect.stringContaining("another value"),
        settings: { open: "attach" },
      });
      expect(savePreference(dir, "hints", true, false).problem).toBeNull();
      expect(read()).toBe('wake_budget = 4\n[tui]\nopen = "attach"\nhints = false\n');
    }).pipe(Effect.scoped),
  );

  it.effect("waits for no other save, and leaves what that one holds", () =>
    Effect.gen(function* () {
      const { dir, file, write, read, names } = yield* config;
      write("");
      NodeFS.writeFileSync(`${file}.lock`, "theirs");
      expect(savePreference(dir, "hints", true, false)).toMatchObject({
        problem: expect.stringContaining("Another save"),
        settings: { hints: true },
      });
      expect(read()).toBe("");
      expect(NodeFS.readFileSync(`${file}.lock`, "utf8")).toBe("theirs");
      NodeFS.rmSync(`${file}.lock`);
      expect(savePreference(dir, "hints", true, false).problem).toBeNull();
      expect(names()).toEqual(["config.toml"]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a file it cannot read or write as it is, and says why", () =>
    Effect.gen(function* () {
      const { dir, file, write, read, names } = yield* config;
      const fails = (text: string, why: string) => {
        write(text);
        const { problem, settings } = savePreference(dir, "hints", true, false);
        expect(problem).toContain("Not saved.");
        expect(problem).toContain(why);
        expect(read()).toBe(text);
        expect(names()).toEqual(["config.toml"]);
        return settings;
      };
      expect(fails("[tui\n", "line 1")).toBeNull();
      expect(fails('[tui]\nopen = "peek"\n', "tui.open")).toBeNull();
      NodeFS.writeFileSync(file, "");
      NodeFS.chmodSync(file, 0o444);
      expect(savePreference(dir, "hints", true, false)).toMatchObject({
        problem: expect.stringContaining("EACCES"),
      });
      NodeFS.chmodSync(file, 0o644);
      NodeFS.chmodSync(dir, 0o555);
      expect(savePreference(dir, "hints", true, false)).toMatchObject({
        problem: expect.stringContaining("EACCES"),
        settings: { hints: true },
      });
      NodeFS.chmodSync(dir, 0o755);
      expect(read()).toBe("");
      NodeFS.rmSync(file);
      NodeFS.symlinkSync("nowhere.toml", file);
      expect(savePreference(dir, "hints", true, false).problem).toContain("ENOENT");
      expect(names()).toEqual(["config.toml"]);
    }).pipe(Effect.scoped),
  );
});
