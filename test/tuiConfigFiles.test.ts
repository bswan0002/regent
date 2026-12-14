/** Opening config files from Ctrl+P, over Fleet, the Inbox and Chat, with a fake editor. */
// @effect-diagnostics nodeBuiltinImport:off -- Writes config files and a fake editor in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { loadSettings } from "../src/config/Config.ts";
import type { ChatSource } from "../src/tui/chatSource.ts";
import { configFiles } from "../src/tui/configFiles.ts";
import { tempStateDir } from "./harness.ts";
import { KEYS, QUIET_CHAT, type RenderOptions, renderTui } from "./tuiRender.ts";
import { INBOX_SAMPLE, sampleInbox, thread } from "./tuiSample.ts";

const CTRL_P = "\u0010";
const ESC = "\u001B[27u";

const open = (options: RenderOptions & { readonly does?: string } = {}) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const configDir = NodePath.join(dir, "config");
    const log = NodePath.join(dir, "log");
    const editor = NodePath.join(dir, "ed");
    const write = (name: string, text: string) => {
      const file = NodePath.join(configDir, name);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, text);
      return file;
    };
    const edits = (does: string) =>
      NodeFS.writeFileSync(
        editor,
        `#!/bin/sh\necho "$@" >> "${log}.part"\n${does}\nmv "${log}.part" "${log}"\n`,
        { mode: 0o755 },
      );
    edits(options.does ?? "");
    const project = write("projects/regent.toml", '[roles.worker]\nmodel = "x"\n');
    write("projects/other.toml", "");
    const role = write("roles/worker.toml", "");
    const chat: ChatSource = {
      ...QUIET_CHAT,
      read: () => Promise.resolve(),
      follow: (_thread, emit) => {
        const said = { id: "said", at: 1, kind: "assistant", text: "Said before." } as const;
        emit({ type: "recorded", session: "s", previousSession: false, items: [said] });
        emit({ type: "native", session: "s", items: [] });
        return {
          stop: () => {},
          receipts: () => Promise.resolve([]),
          page: () => Promise.resolve([]),
        };
      },
      settings: () => {
        const settings = loadSettings(configDir);
        return "problem" in settings ? null : settings.tui;
      },
    };
    const tui = yield* renderTui(90, 40, {
      chat,
      configFiles: configFiles({ configDir, env: { EDITOR: editor, PATH: "/usr/bin:/bin" } }),
      ...options,
    });
    const text = () => tui.lines().join("\n");
    const shows = (what: string) => tui.renders(`"${what}"`, () => text().includes(what));
    const closed = tui.renders("no palette", () => !text().includes("esc close"));
    return {
      ...tui,
      dir,
      configDir,
      project,
      role,
      edits,
      text,
      shows,
      closed,
      find: (query: string) =>
        Effect.gen(function* () {
          yield* tui.press(CTRL_P);
          yield* shows("esc close");
          yield* tui.press(query);
          yield* shows(`› ${query}`);
        }),
      back: Effect.gen(function* () {
        yield* tui.press(ESC);
        yield* closed;
      }),
      /** What the editor was started on, once it has ended. */
      opened: Effect.gen(function* () {
        yield* tui.renders("the editor ended", () => NodeFS.existsSync(log));
        const opened = NodeFS.readFileSync(log, "utf8").trim();
        NodeFS.rmSync(log);
        yield* tui.renders("the editor gone", () => !text().includes("Opening your editor"));
        return opened;
      }),
    };
  });

/** A Thread whose workspace is there. */
const at = (dir: string, name: string, fields: Parameters<typeof thread>[1] = {}) => {
  const each = thread(name, fields);
  return { ...each, workspace: { ...each.workspace, path: dir } };
};

describe("config files in the palette", () => {
  it.effect("opens what applies to the selected Thread in Fleet", () =>
    Effect.gen(function* () {
      const tui = yield* open({ all: true });
      const threads = [
        at(tui.dir, "alpha"),
        at(tui.dir, "beta", { project: "other" }),
        at(tui.dir, "free", { project: "~", role: "general" }),
      ];
      yield* tui.emit({ loaded: true, attention: [], threads });
      for (const [query, title, path] of [
        ["global config", "Edit global config", NodePath.join(tui.configDir, "config.toml")],
        ["project config", "Edit project config  regent", tui.project],
        ["role definition", "Edit role definition  worker in project regent", tui.project],
        ["global role", "Edit global role definition  worker", tui.role],
        [".regent.toml", "Edit workspace .regent.toml  alpha", `${tui.dir}/.regent.toml`],
        ["config directory", "Open config directory", tui.configDir],
      ] as const) {
        yield* tui.select("alpha");
        yield* tui.find(query);
        yield* tui.shows(title);
        yield* tui.press(KEYS.enter);
        yield* tui.closed;
        expect(yield* tui.opened).toBe(path);
      }
      // The other project gives the role no table, so its global file is the one that applies.
      yield* tui.select("beta");
      yield* tui.find("role");
      yield* tui.shows("Edit role definition  worker ");
      expect(tui.text()).not.toContain("Edit global role");
      yield* tui.press(KEYS.enter);
      expect(yield* tui.opened).toBe(tui.role);
      // Outside any project, with the built-in role, only the user's own config is left.
      yield* tui.select("free");
      yield* tui.find("edit");
      yield* tui.shows("Edit global config");
      expect(tui.text()).not.toMatch(/Edit (project|role|global role|workspace)/);
      yield* tui.back;
      expect(NodeFS.existsSync(NodePath.join(tui.configDir, "config.toml"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(tui.dir, ".regent.toml"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("is found by what people call it, and only in a TUI given config files", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      yield* tui.emit({ loaded: true, attention: [], threads: [at(tui.dir, "alpha")] });
      for (const query of ["config", "edit", "settings"]) {
        yield* tui.find(`> ${query}`);
        yield* tui.shows("Edit global config");
        for (const title of ["Edit project", "Edit role", "Edit workspace", "Open config"])
          expect(tui.text()).toContain(title);
        yield* tui.back;
      }
      const without = yield* renderTui(90, 40, { chat: QUIET_CHAT });
      yield* without.emit({ loaded: true, attention: [], threads: [thread("alpha")] });
      yield* without.press(CTRL_P);
      yield* without.renders("the palette", () => without.lines().join().includes("esc close"));
      expect(without.lines().join("\n")).not.toContain("Edit ");
    }).pipe(Effect.scoped),
  );

  it.effect("uses the Inbox item's Thread, or the TUI's own project for an item without one", () =>
    Effect.gen(function* () {
      const tui = yield* open({ inbox: sampleInbox().source });
      yield* tui.emit({
        ...INBOX_SAMPLE,
        threads: INBOX_SAMPLE.threads.map((each) => ({ ...each, role: "worker" })),
      });
      yield* tui.press("i");
      yield* tui.shows("For you");
      yield* tui.find("edit");
      yield* tui.shows("Edit project config  regent");
      yield* tui.shows("Edit role definition");
      yield* tui.back;
      // Its Thread has left the Fleet.
      const [item] = INBOX_SAMPLE.attention;
      yield* tui.emit({
        ...INBOX_SAMPLE,
        attention: [{ ...item!, threadId: "gone", thread: "regent:gone" }],
      });
      yield* tui.renders("one item", () => !tui.text().includes("fix-peek-scroll"));
      yield* tui.find("edit");
      yield* tui.shows("Edit project config  regent");
      expect(tui.text()).not.toMatch(/Edit (role|workspace)/);
    }).pipe(Effect.scoped),
  );

  it.effect("stays with the Thread a reply is written to once its item is gone", () =>
    Effect.gen(function* () {
      const tui = yield* open({ inbox: sampleInbox().source, all: true });
      const item = (id: string) => ({
        ...INBOX_SAMPLE.attention.find(({ kind }) => kind === "headless-failure")!,
        id: `item-${id}` as (typeof INBOX_SAMPLE.attention)[number]["id"],
        threadId: id,
        thread: `regent:${id}`,
      });
      const threads = [at(tui.dir, "alpha"), at(tui.dir, "beta", { project: "other" })];
      yield* tui.emit({ loaded: true, attention: [item("alpha"), item("beta")], threads });
      yield* tui.press("i");
      yield* tui.renders("alpha's item", () => tui.selectedLine()?.includes("alpha") === true);
      yield* tui.press("r");
      yield* tui.shows("⏎ send");
      yield* tui.press("half a reply");
      yield* tui.shows("half a reply");
      yield* tui.emit({ loaded: true, attention: [item("beta")], threads });
      yield* tui.renders("beta's item", () => tui.selectedLine()?.includes("beta") === true);
      yield* tui.find("project config");
      yield* tui.shows("Edit project config  regent");
      yield* tui.press(KEYS.enter);
      expect(yield* tui.opened).toBe(tui.project);
      yield* tui.shows("half a reply");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps Chat's draft and place while the editor runs, and when it fails", () =>
    Effect.gen(function* () {
      const tui = yield* open();
      yield* tui.emit({ loaded: true, attention: [], threads: [at(tui.dir, "alpha")] });
      yield* tui.press("C");
      yield* tui.shows("Said before.");
      yield* tui.press("half a thought");
      yield* tui.shows("half a thought");
      yield* tui.find("role");
      yield* tui.press(KEYS.enter);
      expect(yield* tui.opened).toBe(tui.project);
      yield* tui.shows("half a thought");
      tui.edits(`mv "$0" "$0.gone"; exit 4`);
      yield* tui.find("role");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("ed exited with status 4.");
      yield* tui.shows("half a thought");
      yield* tui.press(", finished");
      yield* tui.shows("half a thought, finished");
    }).pipe(Effect.scoped),
  );

  it.effect("applies what was saved, and names a mistake in it", () =>
    Effect.gen(function* () {
      const tui = yield* open({ does: `printf '[tui]\\nhints = false\\n' > "$1"` });
      yield* tui.emit({ loaded: true, attention: [], threads: [at(tui.dir, "alpha")] });
      yield* tui.shows("ctrl+p commands");
      yield* tui.find("global config");
      yield* tui.press(KEYS.enter);
      yield* tui.opened;
      yield* tui.renders("no hints", () => !tui.text().includes("ctrl+p commands"));
      tui.edits(`printf 'wake = 1\\n' > "$1"`);
      yield* tui.find("global config");
      yield* tui.press(KEYS.enter);
      yield* tui.shows("config.toml: wake:");
      // The keys still work.
      yield* tui.find("global config");
      yield* tui.back;
    }).pipe(Effect.scoped),
  );
});
