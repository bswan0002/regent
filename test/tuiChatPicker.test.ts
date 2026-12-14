/** Chat's @ picker, driven by keys over a Daemon the test plays (#902). */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { ChatEntry } from "../src/chat/operations.ts";
import type { ChatSource, Submission, Submitted } from "../src/tui/chatSource.ts";
import { err, ok } from "../src/tui/statusLine.ts";
import type { ThreadSkill } from "../src/threads/operations.ts";
import type { WorkspacePath } from "../src/workspaces/operations.ts";
import { KEYS, renderTui } from "./tuiRender.ts";
import { thread } from "./tuiSample.ts";

const paste = (text: string) => `\u001B[200~${text}\u001B[201~`;
const ESCAPE = "\u001B";
const CTRL_R = "\u0012";

const paths = (...names: readonly string[]): readonly WorkspacePath[] =>
  names.map((path) => ({ kind: path.endsWith("/") ? "directory" : "file", path }));

const FILES = paths("src/", "src/tui/Chat.ts", "my docs/", "my docs/read me.md", "README.md");
const matching = (query: string) =>
  FILES.filter(({ path }) => path !== query && path.toLowerCase().includes(query.toLowerCase()));

const openChat = (
  options: {
    readonly paths?: (threadId: string, query: string) => Promise<readonly WorkspacePath[]>;
    /** The skills of every Thread here, or of each. None: a Daemon with no list to give. */
    readonly skills?: (threadId: string) => Promise<readonly ThreadSkill[]>;
    readonly items?: readonly ChatEntry[];
    readonly send?: (count: number) => Submitted;
    readonly size?: readonly [number, number];
    readonly read?: (ids: readonly string[]) => Promise<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const sent: Array<{ readonly id: string | undefined; readonly input: Submission }> = [];
    const asked: Array<readonly [string, string]> = [];
    const source: ChatSource = {
      settings: () => ({ open: "chat", click: "chat", hints: true }),
      speaker: "human",
      ...(options.read ? { read: options.read } : {}),
      prepare: (_thread, input, id) => () => {
        sent.push({ id, input });
        return Promise.resolve(options.send?.(sent.length) ?? ok("Accepted"));
      },
      paths: (threadId, query) => {
        asked.push([threadId, query]);
        return options.paths?.(threadId, query) ?? Promise.resolve(matching(query));
      },
      ...(options.skills ? { skills: options.skills } : {}),
      follow: (_thread, event) => {
        event({
          type: "recorded",
          session: "s",
          previousSession: false,
          items: [...(options.items ?? [])],
        });
        event({ type: "native", session: "s", items: [] });
        return {
          stop: () => {},
          receipts: () => Promise.resolve([]),
          page: () => Promise.resolve([]),
        };
      },
    };
    const tui = yield* renderTui(...(options.size ?? [60, 24]), { chat: source });
    yield* tui.emit({
      loaded: true,
      attention: [],
      threads: [thread("reader"), thread("writer")],
    });
    yield* tui.press(KEYS.enter);
    const text = () => tui.lines().join("\n");
    yield* tui.renders("the Chat", () => text().includes("‹") && text().includes("›"));
    /** The list is over the draft, which is the last line with a prompt. */
    const rows = () => {
      const lines = tui.lines();
      const draft = lines.findLastIndex((line) => /^ *›/.test(line));
      return lines.slice(0, draft).filter((line) => /^ +(› )?@/.test(line));
    };
    const chosen = () =>
      rows()
        .find((line) => line.includes("› @"))
        ?.replace(/^ *› /, "")
        .replace(/ {2,}.*$/, "");
    return {
      ...tui,
      sent,
      asked,
      text,
      rows,
      chosen,
      draft: () =>
        tui
          .lines()
          .findLast((line) => /^ *›/.test(line))
          ?.replace(/^ *› ?/, ""),
      /** Types, and waits for the list to choose `row` first. */
      search: (typed: string, row: string) =>
        tui.press(typed).pipe(Effect.andThen(tui.renders(row, () => chosen() === row))),
    };
  });

describe("the @ picker", () => {
  it.effect("accepts a file into the draft without sending, then sends both", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.search("Fix @chat", "@src/tui/Chat.ts");
      expect(chat.text()).toContain("↵ insert");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the mention", () => chat.draft() === "Fix @src/tui/Chat.ts");
      expect(chat.rows()).toEqual([]);
      expect(chat.sent).toEqual([]);
      yield* chat.press("now");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent[0]!.input).toEqual({
        kind: "message",
        body: "Fix @src/tui/Chat.ts now",
        mentions: [{ kind: "file", target: "src/tui/Chat.ts", start: 4, end: 20 }],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("moves around its ends, opens a directory with Tab and selects one with Enter", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.search("@", "@src/");
      yield* chat.press(KEYS.up);
      yield* chat.renders("the last row", () => chat.chosen() === "@README.md");
      yield* chat.press(KEYS.down);
      yield* chat.renders("the first row", () => chat.chosen() === "@src/");
      yield* chat.press(KEYS.down);
      yield* chat.press(KEYS.down);
      yield* chat.renders("the directory", () => chat.chosen() === "@my docs/");
      expect(chat.text()).toContain("Tab open");
      yield* chat.press(KEYS.tab);
      yield* chat.renders("what it holds", () => chat.chosen() === "@my docs/read me.md");
      expect(chat.draft()).toBe("@my docs/");
      yield* chat.press("read");
      yield* chat.renders("the query", () => chat.asked.at(-1)![1] === "my docs/read");
      yield* chat.renders("the file", () => chat.chosen() === "@my docs/read me.md");
      yield* chat.press(KEYS.enter);
      yield* chat.search("in @my", "@my docs/");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("both", () => chat.draft() === "@my docs/read me.md in @my docs/");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent[0]!.input).toMatchObject({
        mentions: [
          { kind: "file", target: "my docs/read me.md" },
          { kind: "directory", target: "my docs/" },
        ],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("closes on Esc for that @ only, and leaves the draft and Chat open", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.search("@read", "@my docs/read me.md");
      yield* chat.press(ESCAPE);
      yield* chat.renders("no list", () => chat.rows().length === 0);
      yield* chat.press("me");
      yield* chat.renders("the text", () => chat.draft() === "@readme");
      expect(chat.rows()).toEqual([]);
      yield* chat.search(" @chat", "@src/tui/Chat.ts");
      yield* chat.press(ESCAPE);
      yield* chat.renders("no list again", () => chat.rows().length === 0);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent[0]!.input).toEqual({ kind: "message", body: "@readme @chat" });
      // The next Message's @ is another one, even where the last one was dismissed.
      yield* chat.search("@read", "@my docs/read me.md");
      yield* chat.press(ESCAPE);
      yield* chat.renders("no list at the start", () => chat.rows().length === 0);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the second send", () => chat.sent.length === 2);
      yield* chat.search("@chat", "@src/tui/Chat.ts");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a pasted or fully typed name as text", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press(paste("See @src/tui/Chat.ts"));
      yield* chat.renders("the text", () => chat.draft() === "See @src/tui/Chat.ts");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      yield* chat.press("@README.md ");
      yield* chat.press("ok");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the next send", () => chat.sent.length === 2);
      expect(chat.sent.map(({ input }) => input)).toEqual([
        { kind: "message", body: "See @src/tui/Chat.ts" },
        { kind: "message", body: "@README.md ok" },
      ]);
      expect(chat.asked.every(([, query]) => !query.includes("Chat"))).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores an answer that comes after more typing", () =>
    Effect.gen(function* () {
      const answers = new Map<string, (found: readonly WorkspacePath[]) => void>();
      const chat = yield* openChat({
        paths: (_, query) => new Promise((resolve) => answers.set(query, resolve)),
      });
      yield* chat.press("@a");
      yield* chat.renders("the first search", () => answers.has("a"));
      expect(chat.text()).toContain("Searching…");
      // Nothing to accept yet, and an Enter meant for the list never sends.
      yield* chat.press(KEYS.enter);
      yield* chat.press("b");
      yield* chat.renders("the second search", () => answers.has("ab"));
      answers.get("ab")!(paths("ab.ts"));
      yield* chat.renders("its answer", () => chat.chosen() === "@ab.ts");
      answers.get("a")!(paths("a.ts"));
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the mention", () => chat.draft() === "@ab.ts");
      expect(chat.sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("searches the Thread it writes to, and drops a late answer for another", () =>
    Effect.gen(function* () {
      let late: (found: readonly WorkspacePath[]) => void = () => {};
      const chat = yield* openChat({
        paths: (id, query) =>
          id === thread("reader").id
            ? new Promise((resolve) => (late = resolve))
            : Promise.resolve(paths(`${query}-writer.ts`)),
      });
      yield* chat.press("@one");
      yield* chat.renders("the search", () => chat.asked.length > 0);
      yield* chat.press(ESCAPE);
      yield* chat.renders("no list", () => !chat.text().includes("Searching…"));
      yield* chat.press(ESCAPE);
      yield* chat.renders("Fleet", () => chat.selectedLine() !== undefined);
      yield* chat.press(KEYS.down);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the other Chat", () => chat.lines()[0]!.includes("writer"));
      yield* chat.press("@one");
      yield* chat.renders("its file", () => chat.chosen() === "@one-writer.ts");
      late(paths("one-reader.ts"));
      yield* chat.press("s");
      yield* chat.renders("its next file", () => chat.chosen() === "@ones-writer.ts");
      expect(chat.asked.at(-1)![0]).toBe(thread("writer").id);
      expect(chat.text()).not.toContain("one-reader");
    }).pipe(Effect.scoped),
  );

  it.effect("says when it cannot search, and Enter closes it before one sends the text", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({
        paths: (_, query) =>
          query === "x" ? Promise.reject(new Error("gone")) : Promise.resolve([]),
      });
      yield* chat.press("ask @x");
      yield* chat.renders("the failure", () => chat.text().includes("Could not search files."));
      yield* chat.press("y");
      yield* chat.renders("no match", () => chat.text().includes("No matching files"));
      yield* chat.press(KEYS.enter);
      yield* chat.renders("no list", () => !chat.text().includes("No matching files"));
      expect(chat.sent).toEqual([]);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent[0]!.input).toEqual({ kind: "message", body: "ask @xy" });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps its choice in a short pane, and takes a click", () =>
    Effect.gen(function* () {
      const many = paths(...Array.from({ length: 10 }, (_, i) => `file-${i}.ts`));
      const chat = yield* openChat({
        paths: () => Promise.resolve(many),
        size: [50, 10],
      });
      yield* chat.search("@", "@file-0.ts");
      expect(chat.rows().length).toBeLessThan(10);
      yield* chat.press(KEYS.up);
      yield* chat.renders("the last", () => chat.chosen() === "@file-9.ts");
      const row = chat.lines().findIndex((line) => line.includes("@file-8.ts"));
      yield* chat.click(10, row + 1);
      yield* chat.renders("the mention", () => chat.draft() === "@file-8.ts");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a row chosen when the same text finds fewer", () =>
    Effect.gen(function* () {
      let found = paths("a1.ts", "a2.ts", "a3.ts");
      const chat = yield* openChat({ paths: () => Promise.resolve(found) });
      yield* chat.search("@a", "@a1.ts");
      yield* chat.press(KEYS.up);
      yield* chat.renders("the last", () => chat.chosen() === "@a3.ts");
      found = paths("a1.ts");
      yield* chat.press(ESCAPE);
      yield* chat.renders("no list", () => chat.rows().length === 0);
      yield* chat.press("\u007F\u007F");
      yield* chat.press("\u007F");
      yield* chat.renders("no draft", () => !chat.draft());
      yield* chat.search("@a", "@a1.ts");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the mention", () => chat.draft() === "@a1.ts");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps mentions through a visit elsewhere, a refusal, a retry and an edit", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({
        send: (count) =>
          count === 1
            ? { ...err("Unknown."), uncertain: true }
            : count === 2
              ? err("Refused.")
              : ok("Accepted"),
      });
      yield* chat.search("@chat", "@src/tui/Chat.ts");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the mention", () => chat.draft() === "@src/tui/Chat.ts");
      yield* chat.press(ESCAPE);
      yield* chat.renders("Fleet", () => chat.selectedLine() !== undefined);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the draft", () => chat.draft() === "@src/tui/Chat.ts");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("unknown", () => chat.text().includes("Delivery unknown"));
      yield* chat.press(CTRL_R);
      yield* chat.renders("refused", () => chat.text().includes("Not sent"));
      // Retried as itself while it might have arrived, with the same selection.
      expect(chat.sent[1]).toEqual(chat.sent[0]);
      yield* chat.press(KEYS.up);
      yield* chat.renders("the draft again", () => chat.draft() === "@src/tui/Chat.ts");
      yield* chat.press("please");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the last send", () => chat.sent.length === 3);
      expect(chat.sent[2]!.input).toEqual({
        kind: "message",
        body: "@src/tui/Chat.ts please",
        mentions: [{ kind: "file", target: "src/tui/Chat.ts", start: 0, end: 16 }],
      });
      expect(chat.sent[2]!.id).not.toBe(chat.sent[0]!.id);
    }).pipe(Effect.scoped),
  );
});

describe("skills in the @ picker", () => {
  const SKILLS: readonly ThreadSkill[] = [
    { name: "tdd", description: "Write the test first, in red and green" },
    { name: "diagnosing-bugs", description: "Find why src/tui broke" },
    { name: "plugin:chat", description: "Talk" },
  ];
  const listed = () => Promise.resolve(SKILLS);
  /** Opens the list where `typed` ends, and waits for the skills, which a later query then has. */
  const openList = (chat: Effect.Success<ReturnType<typeof openChat>>, typed: string) =>
    chat.search(typed, "@tdd");

  it.effect("shows them before paths, with descriptions it does not search", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ skills: listed });
      yield* openList(chat, "@");
      expect(chat.text()).toContain("@tdd  Write the test first");
      expect(chat.rows()).toHaveLength(8);
      yield* chat.search("chat", "@plugin:chat");
      yield* chat.renders("the file too", () => chat.rows().length === 2);
      expect(chat.rows()[1]).toContain("@src/tui/Chat.ts");
      yield* chat.press("\u007F\u007F\u007F\u007F");
      // Only a description has this, and only the paths match it.
      yield* chat.search("src/tui", "@src/tui/Chat.ts");
      expect(chat.rows()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [60, 53, true],
    [44, 39, true],
    // Too narrow for a kind.
    [36, 31, false],
  ] as const)("at %i columns, gives a path the whole row", ([columns, fits, named]) =>
    Effect.gen(function* () {
      const whole = "x".repeat(fits);
      const chat = yield* openChat({
        size: [columns, 24],
        skills: listed,
        paths: () => Promise.resolve(paths("src/", whole, whole + "y")),
      });
      yield* openList(chat, "@");
      yield* chat.renders("the paths", () => chat.rows().length === 6);
      const rows = chat.rows().map((row) => row.trim());
      expect(rows[0]).toMatch(/^› @tdd {2}Write the test/);
      expect(rows[1]).toMatch(/^@diagnosing-bugs {2}Find why/);
      expect(rows.slice(0, 3).map((row) => row.endsWith(" skill"))).toEqual([named, named, named]);
      expect(rows.slice(3, 5)).toEqual(["@src/", "@" + whole]);
      expect(rows[5]).toMatch(/^@x+…x+y$/);
      expect(rows[5]).toHaveLength(fits + 1);
    }).pipe(Effect.scoped),
  );

  it.effect("sends the ones selected, in order, and leaves typed names as text", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ skills: listed });
      yield* openList(chat, "Use @");
      yield* chat.search("diag", "@diagnosing-bugs");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the skill", () => chat.draft() === "Use @diagnosing-bugs");
      expect(chat.sent).toEqual([]);
      yield* openList(chat, "then @");
      yield* chat.press(KEYS.enter);
      yield* chat.search("on @Chat.ts", "@src/tui/Chat.ts");
      yield* chat.press(KEYS.enter);
      yield* chat.press(paste("not @tdd"));
      yield* chat.press(" nor @tdd ");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent[0]!.input).toEqual({
        kind: "message",
        body: "Use @diagnosing-bugs then @tdd on @src/tui/Chat.ts not @tdd nor @tdd ",
        mentions: [
          { kind: "skill", target: "diagnosing-bugs", start: 4, end: 20 },
          { kind: "skill", target: "tdd", start: 26, end: 30 },
          { kind: "file", target: "src/tui/Chat.ts", start: 34, end: 50 },
        ],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("drops a skill whose name is edited, and keeps one through an uncertain retry", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({
        skills: listed,
        send: (count) => (count === 1 ? { ...err("Unknown."), uncertain: true } : ok("Accepted")),
      });
      yield* openList(chat, "@");
      yield* chat.press(KEYS.enter);
      yield* openList(chat, "@");
      yield* chat.search("diag", "@diagnosing-bugs");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("both", () => chat.draft() === "@tdd @diagnosing-bugs");
      yield* chat.press("\u007F\u007F");
      yield* chat.renders("the edit", () => chat.draft() === "@tdd @diagnosing-bug");
      yield* chat.press(ESCAPE);
      yield* chat.renders("no list", () => chat.rows().length === 0);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("unknown", () => chat.text().includes("Delivery unknown"));
      yield* chat.press(CTRL_R);
      yield* chat.renders("the retry", () => chat.sent.length === 2);
      expect(chat.sent[1]).toEqual(chat.sent[0]);
      expect(chat.sent[0]!.input).toEqual({
        kind: "message",
        body: "@tdd @diagnosing-bug",
        mentions: [{ kind: "skill", target: "tdd", start: 0, end: 4 }],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the chosen file when skills come late, however many match", () =>
    Effect.gen(function* () {
      let late: (found: readonly ThreadSkill[]) => void = () => {};
      const chat = yield* openChat({ skills: () => new Promise((resolve) => (late = resolve)) });
      yield* chat.search("@chat", "@src/tui/Chat.ts");
      expect(chat.text()).toContain("Finding skills…");
      late(Array.from({ length: 12 }, (_, i) => ({ name: `chat-${i}` })));
      yield* chat.renders("the skills", () => chat.rows().length === 10);
      expect(chat.chosen()).toBe("@src/tui/Chat.ts");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the file", () => chat.draft() === "@src/tui/Chat.ts");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent[0]!.input).toMatchObject({ mentions: [{ kind: "file" }] });
    }).pipe(Effect.scoped),
  );

  it.effect("accepts a skill while files are still searched, and never a file found before", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({
        skills: listed,
        paths: (_, query) =>
          query.startsWith("td") ? new Promise(() => {}) : Promise.resolve(matching(query)),
      });
      yield* openList(chat, "@");
      yield* chat.press("t");
      yield* chat.press("d");
      yield* chat.renders("the next search", () => chat.asked.at(-1)![1] === "td");
      yield* chat.press(KEYS.up);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the skill", () => chat.draft() === "@tdd");
    }).pipe(Effect.scoped),
  );

  it.effect("moves around the rows shown while files are still searched", () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 12 }, (_, i) => ({ name: `chat-${i}` }));
      const chat = yield* openChat({
        skills: () => Promise.resolve(many),
        paths: () => new Promise(() => {}),
      });
      yield* chat.search("@chat", "@chat-0");
      yield* chat.press(KEYS.up);
      yield* chat.renders("the last row", () => chat.chosen() === "@chat-9");
      yield* chat.press(KEYS.down);
      yield* chat.renders("the first row", () => chat.chosen() === "@chat-0");
    }).pipe(Effect.scoped),
  );

  it.effect("asks again for each @, and never offers a skill from the last answer", () =>
    Effect.gen(function* () {
      let asked = 0;
      const chat = yield* openChat({
        paths: () => Promise.resolve([]),
        skills: () => (asked++ === 0 ? listed() : new Promise(() => {})),
      });
      yield* openList(chat, "@td");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the mention", () => chat.draft() === "@tdd");
      yield* chat.press("@td");
      yield* chat.renders("the next search", () => chat.text().includes("Finding skills…"));
      expect(asked).toBe(2);
      expect(chat.rows()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("says which source is missing, and works with the other", () =>
    Effect.gen(function* () {
      const broken = () => Promise.reject(new Error("gone"));
      const files = yield* openChat({ skills: broken });
      yield* files.search("@chat", "@src/tui/Chat.ts");
      yield* files.renders("the gap", () => files.text().includes("Skills unavailable"));
      yield* files.press(KEYS.enter);
      yield* files.renders("the file", () => files.draft() === "@src/tui/Chat.ts");

      const skills = yield* openChat({ skills: listed, paths: broken });
      yield* openList(skills, "@");
      yield* skills.renders("the gap", () => skills.text().includes("Could not search files."));
      yield* skills.press(KEYS.enter);
      yield* skills.renders("the skill", () => skills.draft() === "@tdd");

      const neither = yield* openChat({ skills: broken, paths: broken });
      yield* neither.press("@x");
      yield* neither.renders("both", () => neither.text().includes("Could not search files or sk"));
    }).pipe(Effect.scoped),
  );

  it.effect("lists another Thread's own, not a late answer for the last one", () =>
    Effect.gen(function* () {
      let late: (found: readonly ThreadSkill[]) => void = () => {};
      const chat = yield* openChat({
        paths: () => Promise.resolve([]),
        skills: (id) =>
          id === thread("reader").id
            ? new Promise((resolve) => (late = resolve))
            : Promise.resolve([{ name: "writer-only" }]),
      });
      yield* chat.press("@on");
      yield* chat.renders("the search", () => chat.text().includes("Finding skills…"));
      yield* chat.press(ESCAPE);
      yield* chat.renders("no list", () => !chat.text().includes("Finding skills…"));
      yield* chat.press(ESCAPE);
      yield* chat.renders("Fleet", () => chat.selectedLine() !== undefined);
      yield* chat.press(KEYS.down);
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the other Chat", () => chat.lines()[0]!.includes("writer"));
      yield* chat.search("@on", "@writer-only");
      late([{ name: "on-reader" }]);
      yield* chat.press("l");
      yield* chat.renders("the next query", () => chat.asked.at(-1)![1] === "onl");
      expect(chat.rows().join()).not.toContain("on-reader");
    }).pipe(Effect.scoped),
  );

  it.effect("tells two of one name apart by their files", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({
        paths: () => Promise.resolve([]),
        skills: () =>
          Promise.resolve([
            { name: "tdd", description: "One", path: "/a/SKILL.md" },
            { name: "tdd", description: "Two", path: "/b/SKILL.md" },
          ]),
      });
      yield* chat.search("@tdd", "@tdd");
      yield* chat.press(KEYS.down);
      yield* chat.renders("the second", () => /› @tdd {2}\/b\/SKILL.md/.test(chat.text()));
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the mention", () => chat.draft() === "@tdd");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      expect(chat.sent[0]!.input).toMatchObject({
        mentions: [{ kind: "skill", target: "tdd", path: "/b/SKILL.md" }],
      });
    }).pipe(Effect.scoped),
  );
});
