// @effect-diagnostics nodeBuiltinImport:off -- Writes synthetic config and reads the requests a child recorded in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { DEFAULT_SETTINGS, load, loadSettings } from "../src/config/Config.ts";
import { NO_PROJECT } from "../src/threads/vocabulary.ts";
import { makeChatLifecycle } from "../src/tui/chatLifecycle.ts";
import { tempStateDir } from "./harness.ts";

describe("the user's [tui] settings", () => {
  it.effect(
    "defaults to Chat, leaves click unset to follow open, and resolves the commands like layouts",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        expect(loadSettings(dir)).toMatchObject({ tui: { open: "chat", hints: true } });
        const settings = (lines: string) => {
          NodeFS.writeFileSync(NodePath.join(dir, "config.toml"), `[tui]\n${lines}`);
          return loadSettings(dir);
        };
        expect(settings('open = "attach"')).toMatchObject({ tui: { open: "attach" } });
        expect(settings('open = "attach"')).not.toHaveProperty("tui.click");
        expect(settings("hints = false")).toMatchObject({ tui: { hints: false } });
        expect(settings('hints = "off"')).toMatchObject({ key: "tui.hints" });
        expect(
          settings(
            'open = "attach"\nclick = "select"\nchat_enter = "on entry"\nchat_leave = ["./restore", "--back"]',
          ),
        ).toMatchObject({
          tui: {
            open: "attach",
            click: "select",
            chatEnter: [NodePath.join(dir, "on entry")],
            chatLeave: [NodePath.join(dir, "restore"), "--back"],
          },
        });
        expect(
          settings('click = "attach"\nchat_enter = ["on-path", "one argument"]'),
        ).toMatchObject({
          tui: { open: "chat", click: "attach", chatEnter: ["on-path", "one argument"] },
        });
        expect(settings('open = "select"')).toMatchObject({ key: "tui.open" });
        expect(settings('open = "peek"')).toMatchObject({ key: "tui.open" });
        expect(settings('click = "typo"')).toMatchObject({ key: "tui.click" });
        expect(settings("chat_enter = []")).toMatchObject({ key: "tui.chat_enter.0" });
        expect(settings('chat_exit = "x"')).toMatchObject({ key: "tui.chat_exit" });
      }).pipe(Effect.scoped),
  );

  it.effect("reads any part of a palette beside the Chat commands, and names a bad colour", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const settings = (lines: string) => {
        NodeFS.writeFileSync(NodePath.join(dir, "config.toml"), `[tui]\n${lines}`);
        return loadSettings(dir);
      };
      expect(
        settings('chat_enter = "on"\n[tui.colors]\ncode = "#ce9178"\nselection = "#3A3D41"'),
      ).toMatchObject({
        tui: {
          open: "chat",
          chatEnter: [NodePath.join(dir, "on")],
          colors: { code: "#ce9178", selection: "#3A3D41" },
        },
      });
      expect(
        settings('[tui.colors]\nhuman = "#9cdcfe"\nagent = "#dcdcaa"\nspeaker = "#ffffff"'),
      ).toMatchObject({
        tui: { colors: { human: "#9cdcfe", agent: "#dcdcaa", speaker: "#ffffff" } },
      });
      for (const value of ["rust", "#fff", "ce9178", "#ce91780", ""])
        expect(settings(`[tui.colors]\ncode = "${value}"`)).toMatchObject({
          key: "tui.colors.code",
          problem: expect.stringContaining('such as "#ce9178"'),
        });
      expect(settings('[tui.colors]\ncodee = "#ce9178"')).toMatchObject({
        key: "tui.colors.codee",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects Chat commands in a project file", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      NodeFS.mkdirSync(NodePath.join(dir, "projects"));
      NodeFS.writeFileSync(
        NodePath.join(dir, "projects", "alpha.toml"),
        `root = "${dir}"\n[tui]\nchat_enter = "untrusted"\n`,
      );
      expect(load(dir)).toMatchObject({ projectProblems: [{ key: "tui" }], projects: [] });
    }).pipe(Effect.scoped),
  );
});

const thread = { id: "t-1", name: "orchard", project: "alpha", body: "private message" };
const first = { id: thread.id, name: thread.name };

const record = (path: string, code = "") => [
  process.execPath,
  "-e",
  `const fs = require("node:fs");
   const { REGENT_TOKEN, REGENT_HOOK_CREDENTIAL, OPENAI_API_KEY, REX_BLOCK } = process.env;
   const request = JSON.parse(fs.readFileSync(0, "utf8"));
   fs.appendFileSync(process.argv[1], JSON.stringify({
     ...request, REGENT_TOKEN, REGENT_HOOK_CREDENTIAL, OPENAI_API_KEY, REX_BLOCK
   }) + "\\n");
   ${code}`,
  path,
];

const read = (path: string) =>
  NodeFS.readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

describe("Chat commands", () => {
  it.effect("pairs each visit's state through rapid Esc and reopen, then leaves on exit", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const path = NodePath.join(dir, "calls");
      const errors: string[] = [];
      const report = (message: string) => errors.push(message);
      const life = makeChatLifecycle("block:here", {
        REGENT_TOKEN: "secret",
        REGENT_HOOK_CREDENTIAL: "secret",
        OPENAI_API_KEY: "secret",
        REX_BLOCK: "block:here",
      });
      const settings = {
        ...DEFAULT_SETTINGS.tui,
        chatEnter: record(path, 'console.log("restore " + request.thread.id)'),
        chatLeave: record(path),
      };
      const leave = life.enter(settings, thread, report);
      leave();
      const second = { id: "t-2", name: "fruit" };
      life.enter(settings, { ...second, project: NO_PROJECT }, report);
      leave();
      expect(NodeFS.existsSync(path)).toBe(false);
      yield* Effect.promise(life.drain);
      yield* Effect.promise(life.drain);
      const common = { version: 1, origin: { block: "block:here" }, REX_BLOCK: "block:here" };
      const a = { ...common, project: { name: "alpha" }, thread: first };
      const b = { ...common, project: null, thread: second };
      expect(errors).toEqual([]);
      expect(read(path)).toEqual([
        { ...a, event: "enter", state: null },
        { ...a, event: "leave", state: "restore t-1" },
        { ...b, event: "enter", state: null },
        { ...b, event: "leave", state: "restore t-2" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("discards failed or oversized output, reports safely and keeps running commands", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const path = NodePath.join(dir, "calls");
      const life = makeChatLifecycle(undefined, {});
      const errors: string[] = [];
      const visit = (chatEnter: string[]) =>
        life.enter(
          { ...DEFAULT_SETTINGS.tui, chatEnter, chatLeave: record(path) },
          thread,
          (message) => errors.push(message),
        );
      visit([NodePath.join(dir, "missing")]);
      visit([process.execPath, "-e", 'console.log("x".repeat(4097))']);
      visit([
        process.execPath,
        "-e",
        'console.error("private"); console.log("unsafe"); process.exitCode=1',
      ]);
      yield* Effect.promise(life.drain);
      expect(errors).toEqual(Array(3).fill("Chat command tui.chat_enter failed."));
      expect(read(path)).toEqual(
        Array.from({ length: 3 }, () => ({
          version: 1,
          event: "leave",
          origin: null,
          thread: first,
          project: { name: "alpha" },
          state: null,
        })),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("bounds pending visits without losing the matching leave", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const path = NodePath.join(dir, "calls");
      const life = makeChatLifecycle(undefined, {});
      const errors: string[] = [];
      for (let i = 0; i < 5; i++) {
        life.enter({ ...DEFAULT_SETTINGS.tui, chatLeave: record(path) }, thread, (message) =>
          errors.push(message),
        )();
      }
      yield* Effect.promise(life.drain);
      expect(errors).toEqual(["Chat commands are still busy. Skipped this pair."]);
      expect(read(path)).toHaveLength(4);
    }).pipe(Effect.scoped),
  );
});
