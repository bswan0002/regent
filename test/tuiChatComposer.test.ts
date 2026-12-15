import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { ChatEntry, ChatEvent } from "../src/chat/operations.ts";
import type { ChatSource } from "../src/tui/chatSource.ts";
import type { FleetThread } from "../src/tui/fleetModel.ts";
import { err, ok, type Status } from "../src/tui/statusLine.ts";
import { realDeadline } from "./realWait.ts";
import { KEYS, QUIET_CHAT, renderTui, SPINNER } from "./tuiRender.ts";
import { type Fields, INBOX_SAMPLE, NOW, sampleInbox, thread } from "./tuiSample.ts";

const SHIFT_ENTER = "\u001B[13;2u";
const LEGACY_SHIFT_ENTER = "\u001B[27;2;13~";
const CTRL_R = "\u0012";
const unknown = { ...err("Delivery unknown."), uncertain: true };

interface Sent {
  readonly id: string | undefined;
  readonly body: string;
  readonly end: (status: Status & { readonly uncertain?: boolean }) => void;
}

const said = (id: string, at: number, text: string): ChatEntry => ({
  id,
  at,
  kind: "assistant",
  text,
});
const steps = (count: number) =>
  said("steps", 1, Array.from({ length: count }, (_, i) => `Step ${i + 1}.`).join("\n"));

/** Chat with a Daemon the test plays: it ends each send and saves what it chooses to. */
const openChat = (
  options: {
    readonly items?: readonly ChatEntry[];
    readonly size?: readonly [number, number];
    readonly page?: () => Promise<readonly ChatEvent[]>;
    /** What the Daemon saved before the tail that `tail` sends. */
    readonly recordedPage?: () => readonly ChatEntry[];
    readonly read?: () => Promise<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const sent: Sent[] = [];
    let items = options.items ?? [];
    let emit: (event: ChatEvent) => void = () => {};
    let lose: (reason: string) => void = () => {};
    const record = () =>
      emit({ type: "recorded", session: "s", previousSession: false, items: [...items] });
    const source: ChatSource = {
      ...(options.read ? { read: options.read } : {}),
      settings: () => ({ open: "chat", click: "chat", hints: true }),
      speaker: "human",
      prepare: (_thread, input, id) => () => {
        if (input.kind !== "message") throw new Error("Expected a Message");
        const ended = Promise.withResolvers<Status & { readonly uncertain?: boolean }>();
        sent.push({ id, body: input.body, end: ended.resolve });
        return ended.promise;
      },
      follow: (_thread, event, lost) => {
        emit = event;
        lose = lost;
        record();
        emit({
          type: "native",
          session: "s",
          items: [],
          ...(options.page ? { before: "earlier" } : {}),
        });
        return {
          stop: () => {},
          receipts: () => Promise.resolve([]),
          page: () =>
            options.recordedPage
              ? Promise.resolve([
                  {
                    type: "recorded",
                    session: "s",
                    previousSession: false,
                    items: [...options.recordedPage()],
                  },
                ])
              : (options.page?.() ?? Promise.resolve([])),
        };
      },
    };
    const tui = yield* renderTui(...(options.size ?? [60, 20]), { chat: source });
    yield* tui.emit({ loaded: true, attention: [], threads: [thread("reader")] });
    yield* tui.press(KEYS.enter);
    const text = () => tui.lines().join("\n");
    yield* tui.renders("the Chat", () => text().includes("‹") && text().includes("›"));
    return {
      ...tui,
      sent,
      text,
      /** What the composer holds, after its prompt. */
      draft: () =>
        tui
          .lines()
          .find((line) => /^ *›/.test(line))
          ?.replace(/^ *› ?/, ""),
      count: (what: string) => text().split(what).length - 1,
      save: (...more: readonly ChatEntry[]) =>
        Effect.sync(() => {
          items = [...items, ...more];
          record();
        }),
      lose: (reason: string) => Effect.sync(() => lose(reason)),
      /** The Daemon reports the Thread's turn state. */
      turn: (state: Fields["state"], fields: Partial<FleetThread> = {}) =>
        tui.update({ threads: [{ ...thread("reader", { state: state! }), ...fields }] }),
      /** A full page of newer history: the rows before it are a page away. */
      tail: (...newest: readonly ChatEntry[]) =>
        Effect.sync(() =>
          emit({
            type: "recorded",
            session: "s",
            previousSession: false,
            items: [...newest],
            before: { at: newest[0]!.at, source: 0, row: 0 },
          }),
        ),
      saved: (message: Sent, at = NOW) => ({
        id: "message:" + message.id,
        at,
        kind: "message" as const,
        author: "human",
        text: message.body,
        status: "pending",
      }),
    };
  });

describe("sending a Message", () => {
  it.effect("shows it at once, without progress, and never twice", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("First note");
      yield* chat.renders("the draft", () => chat.draft() === "First note");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the Message", () => chat.text().includes("┃ First note"));
      expect(chat.draft()).toBe("");
      const shown = chat.lines();
      // The saved row can come before the acknowledgement, and changes nothing on screen.
      yield* chat.save(chat.saved(chat.sent[0]!));
      yield* chat.press("x");
      yield* chat.renders("a later frame", () => chat.draft() === "x");
      expect(chat.lines().slice(0, 14)).toEqual(shown.slice(0, 14));
      chat.sent[0]!.end(ok("Queued for the next turn"));
      yield* chat.press("y");
      yield* chat.renders("another frame", () => chat.draft() === "xy");
      expect(chat.count("First note")).toBe(1);
      expect(chat.frames().join("\n")).not.toMatch(/Sending|Sent|Queued|pending/);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps rapid sends apart and in order, even in one read of the keyboard", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("one");
      yield* chat.renders("the draft", () => chat.draft() === "one");
      yield* chat.press("\u001B[13utwo");
      yield* chat.renders("the next draft", () => chat.draft() === "two");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("both", () => chat.text().includes("┃ two"));
      expect(chat.text().indexOf("┃ one")).toBeLessThan(chat.text().indexOf("┃ two"));
      // The second waits for the first, so a slow start cannot swap them.
      expect(chat.sent.map(({ body }) => body)).toEqual(["one"]);
      chat.sent[0]!.end(ok("Sent"));
      yield* chat.renders("the second send", () => chat.sent.length === 2);
      yield* chat.save(chat.saved(chat.sent[0]!), chat.saved(chat.sent[1]!));
      chat.sent[1]!.end(ok("Sent"));
      yield* chat.press("z");
      yield* chat.renders("a later frame", () => chat.draft() === "z");
      expect([chat.count("┃ one"), chat.count("┃ two")]).toEqual([1, 1]);
      expect(chat.sent).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a refused Message apart from a newer draft and sends it again on Ctrl+R", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("Deploy it");
      yield* chat.renders("the draft", () => chat.draft() === "Deploy it");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      yield* chat.press("Newer words");
      yield* chat.renders("the newer draft", () => chat.draft() === "Newer words");
      chat.sent[0]!.end(err("The disk is full."));
      yield* chat.renders("the failure", () =>
        chat.text().includes("Not sent · The disk is full."),
      );
      expect(chat.text()).toContain("Ctrl+R to retry");
      expect(chat.text()).toContain("┃ Deploy it");
      expect(chat.draft()).toBe("Newer words");
      yield* chat.press(CTRL_R);
      yield* chat.renders("the retry", () => chat.sent.length === 2);
      yield* chat.renders("no failure", () => !chat.text().includes("Not sent"));
      expect(chat.sent[1]).toMatchObject({ body: "Deploy it" });
      expect(chat.sent[1]!.id).not.toBe(chat.sent[0]!.id);
      expect(chat.draft()).toBe("Newer words");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "retries an unknown delivery as the same Message, and settles it once it shows up",
    () =>
      Effect.gen(function* () {
        const chat = yield* openChat();
        for (const body of ["Alpha", "Beta"]) {
          yield* chat.press(body);
          yield* chat.renders("the draft", () => chat.draft() === body);
          yield* chat.press(KEYS.enter);
          yield* chat.renders("the Message", () => chat.text().includes("┃ " + body));
        }
        chat.sent[0]!.end(unknown);
        yield* chat.renders("the next send", () => chat.sent.length === 2);
        chat.sent[1]!.end(unknown);
        yield* chat.renders("both unknown", () => chat.count("Delivery unknown") === 2);
        expect(chat.text()).not.toContain("Not sent");
        // The Daemon had the first all along.
        yield* chat.save(chat.saved(chat.sent[0]!));
        yield* chat.renders("one settled", () => chat.count("Delivery unknown") === 1);
        expect(chat.count("┃ Alpha")).toBe(1);
        yield* chat.press(CTRL_R);
        yield* chat.renders("one retry", () => chat.sent.length === 3);
        expect(chat.sent[2]).toMatchObject({ id: chat.sent[1]!.id, body: "Beta" });
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a refused Message below later ones, so nothing moves when they are saved", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ size: [60, 30] });
      for (const body of ["Alpha", "Beta", "Gamma"]) {
        yield* chat.press(body);
        yield* chat.renders("the draft", () => chat.draft() === body);
        yield* chat.press(KEYS.enter);
        yield* chat.renders("the Message", () => chat.text().includes("┃ " + body));
      }
      chat.sent[0]!.end(ok("Sent"));
      yield* chat.renders("the second send", () => chat.sent.length === 2);
      chat.sent[1]!.end(err("The disk is full."));
      yield* chat.renders("the third send", () => chat.sent.length === 3);
      yield* chat.renders("the failure", () => chat.text().includes("Not sent"));
      chat.sent[2]!.end(ok("Sent"));
      const order = () =>
        chat.lines().flatMap((line) => /┃ (Alpha|Beta|Gamma)/.exec(line)?.[1] ?? []);
      expect(order()).toEqual(["Alpha", "Gamma", "Beta"]);
      yield* chat.save(chat.saved(chat.sent[0]!), chat.saved(chat.sent[2]!));
      yield* chat.press("x");
      yield* chat.renders("a later frame", () => chat.draft() === "x");
      expect(order()).toEqual(["Alpha", "Gamma", "Beta"]);
    }).pipe(Effect.scoped),
  );

  it.effect("says when Ctrl+R sends several failed Messages, and sends them in order", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ size: [60, 30] });
      for (const [at, body] of ["Alpha", "Beta"].entries()) {
        yield* chat.press(body);
        yield* chat.renders("the draft", () => chat.draft() === body);
        yield* chat.press(KEYS.enter);
        yield* chat.renders("the send", () => chat.sent.length === at + 1);
        chat.sent[at]!.end(err("The disk is full."));
        yield* chat.renders("the failure", () => chat.count("Not sent") === at + 1);
      }
      expect(chat.count("Ctrl+R")).toBe(1);
      expect(chat.text()).toContain("Ctrl+R to retry all 2 · ↑ to edit");
      yield* chat.press(CTRL_R);
      yield* chat.renders("the first retry", () => chat.sent.length === 3);
      chat.sent[2]!.end(ok("Sent"));
      yield* chat.renders("the second retry", () => chat.sent.length === 4);
      expect(chat.sent.slice(2).map(({ body }) => body)).toEqual(["Alpha", "Beta"]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows a Message once when newer history pushed its saved row off the tail", () =>
    Effect.gen(function* () {
      let older: readonly ChatEntry[] = [];
      const chat = yield* openChat({
        size: [60, 24],
        recordedPage: () => older,
      });
      for (const [at, body] of ["Alpha", "Beta"].entries()) {
        yield* chat.press(body);
        yield* chat.renders("the draft", () => chat.draft() === body);
        yield* chat.press(KEYS.enter);
        yield* chat.renders("the send", () => chat.sent.length === at + 1);
        // The Daemon took both. It said so only for the first.
        chat.sent[at]!.end(at ? unknown : ok("Sent"));
      }
      yield* chat.renders("the unknown delivery", () => chat.text().includes("Delivery unknown"));
      older = chat.sent.map((message) => chat.saved(message));
      yield* chat.tail(said("later", NOW + 60_000, "Much later.\n".repeat(30)));
      yield* chat.renders("the tail", () => chat.text().includes("Much later."));
      // Accepted, it has a saved row further up. The other may not.
      yield* chat.renders("no copy of the first", () => !chat.text().includes("┃ Alpha"));
      expect(chat.text()).toContain("Delivery unknown");
      while (!chat.text().includes("┃ Alpha")) {
        const before = chat.text();
        yield* chat.press(KEYS.pageUp);
        yield* chat.renders("rows further up", () => chat.text() !== before);
      }
      expect(chat.count("┃ Beta")).toBe(1);
      yield* chat.press("\f");
      yield* chat.renders("the tail again", () => !chat.text().includes("latest"));
      expect(chat.text()).not.toMatch(/┃|Delivery unknown/);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a retried Message in sight until its saved row comes", () =>
    Effect.gen(function* () {
      const receipt = Promise.withResolvers<void>();
      let reported = false;
      const chat = yield* openChat({
        size: [60, 24],
        recordedPage: () => [],
        read: () => {
          reported = true;
          return receipt.promise;
        },
      });
      yield* chat.press("Alpha");
      yield* chat.renders("the draft", () => chat.draft() === "Alpha");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      chat.sent[0]!.end(err("The disk is full."));
      yield* chat.renders("the failure", () => chat.text().includes("Not sent"));
      const later = {
        ...said("later", NOW + 60_000, "Much later.\n".repeat(30)),
        unread: "later",
      };
      yield* chat.tail(later);
      yield* chat.renders("the tail", () => chat.text().includes("Much later."));
      yield* chat.renders("its receipt on the way", () => reported);
      yield* chat.press(CTRL_R);
      yield* chat.renders("the retry", () => chat.sent.length === 2);
      chat.sent[1]!.end(ok("Sent"));
      yield* chat.press("x");
      yield* chat.renders("a later frame", () => chat.draft() === "x");
      expect(chat.count("┃ Alpha")).toBe(1);
      // A receipt changes the history on screen. It brings no newer one.
      receipt.resolve();
      yield* chat.press("y");
      yield* chat.renders("the frame after it", () => chat.draft() === "xy");
      expect(chat.count("┃ Alpha")).toBe(1);
      yield* chat.tail(later, chat.saved(chat.sent[1]!, NOW + 120_000));
      yield* chat.press("z");
      yield* chat.renders("another frame", () => chat.draft() === "xyz");
      expect(chat.count("┃ Alpha")).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("takes a failed Message back for editing only into an empty composer", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("Fix teh build");
      yield* chat.renders("the draft", () => chat.draft() === "Fix teh build");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      chat.sent[0]!.end(unknown);
      yield* chat.renders("the failure", () => chat.text().includes("↑ to edit"));
      yield* chat.press("n");
      yield* chat.renders("a newer draft", () => chat.draft() === "n");
      yield* chat.press(KEYS.up);
      yield* chat.press("o");
      yield* chat.renders("the newer draft kept", () => chat.draft() === "no");
      yield* chat.press("\u007F\u007F");
      yield* chat.renders("an empty composer", () => chat.draft() === "");
      yield* chat.press(KEYS.up);
      yield* chat.renders("the text back", () => chat.draft() === "Fix teh build");
      expect(chat.text()).not.toContain("Delivery unknown");
      // Unchanged, it is still the same Message.
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the retry", () => chat.sent.length === 2);
      expect(chat.sent[1]!.id).toBe(chat.sent[0]!.id);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a Message that fails after Escape", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("Are you there?");
      yield* chat.renders("the draft", () => chat.draft() === "Are you there?");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the send", () => chat.sent.length === 1);
      yield* chat.press("\u001B");
      yield* chat.renders("the Fleet", () => chat.selectedLine() !== undefined);
      chat.sent[0]!.end(err("The disk is full."));
      yield* chat.renders("the failure in Fleet", () => chat.text().includes("Message not sent: "));
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the failed Message", () => chat.text().includes("┃ Are you there?"));
      expect(chat.text()).toContain("Not sent");
      expect(chat.sent).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("a failed approval", () => {
  it.effect("leaves the operation and its directory in the smallest pane", () =>
    Effect.gen(function* () {
      const { source: inbox } = sampleInbox();
      const tui = yield* renderTui(60, 7, {
        inbox,
        chat: {
          ...QUIET_CHAT,
          prepare: () => () => Promise.resolve(err("The daemon could not save it.")),
        },
      });
      yield* tui.emit(INBOX_SAMPLE);
      yield* tui.resize(100, 30);
      while (!tui.selectedLine()?.includes("fix-peek-scroll")) {
        const before = tui.selectedLine();
        yield* tui.press(KEYS.down);
        yield* tui.renders("the next row", () => tui.selectedLine() !== before);
      }
      yield* tui.press("C");
      yield* tui.renders("the choices", () => tui.lines().join("\n").includes("Allow Bash?"));
      yield* tui.resize(60, 7);
      const call = () =>
        ["│ vp test run test/peek.test.ts", "│ In  ~/"].every((part) =>
          tui.lines().some((line) => line.includes(part)),
        );
      yield* tui.renders("the small card", () => tui.lines().length === 7 && call());
      const unarmed = tui.flushes();
      yield* tui.press("y");
      yield* tui.renders(
        "the choice",
        () => tui.lines().join("\n").includes("Allow once?") && tui.flushes() > unarmed,
      );
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the failure", () => tui.lines().join("\n").includes("× The daemon"));
      expect(call()).toBe(true);
      // However little room the error leaves, what Enter does stays in sight.
      yield* tui.resize(28, 7);
      yield* tui.renders("the smallest pane", () => tui.lines()[1]?.length === 27);
      for (const [key, cue] of [
        ["n", "Allow Bash?"],
        ["y", "↵ confirm"],
      ] as const) {
        yield* tui.press(key);
        yield* tui.renders(cue, () => tui.lines().join("\n").includes(cue));
      }
      expect(tui.lines()[1]).toContain("× The daemon could");
      expect(tui.lines().at(-1)).toMatch(/ctrl\+p$/);
    }).pipe(Effect.scoped),
  );
});

describe("the composer", () => {
  it.effect("says nothing a prompt and a caret already say", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(3)] });
      yield* chat.renders("the history", () => chat.text().includes("Step 3."));
      expect(chat.text()).not.toMatch(/Message|Write a|send|Esc|latest|↵|PgUp/);
      expect(chat.lines().at(-1)!.trim()).toBe("ctrl+p commands");
      yield* chat.press("a");
      yield* chat.renders("the draft", () => chat.draft() === "a");
      expect(chat.lines().at(-1)!.trim()).toBe("ctrl+p commands");
      yield* chat.press(KEYS.tab + "b");
      yield* chat.renders("an indent", () => /^a {4}b$/.test(chat.draft() ?? ""));
    }).pipe(Effect.scoped),
  );

  it.effect("starts a line on every newline key and never sends on one", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("a");
      for (const [key, next] of [
        [SHIFT_ENTER, "b"],
        ["\n", "c"],
        ["\u001B\r", "d"],
      ] as const) {
        yield* chat.press(key);
        yield* chat.press(next);
        yield* chat.renders("the new line", () => chat.lines().some((l) => l.trim() === next));
      }
      // Rex sends this until it is asked for the Kitty protocol. It must not send or type.
      yield* chat.press(LEGACY_SHIFT_ENTER);
      yield* chat.press("e");
      yield* chat.renders("the same line", () => chat.lines().some((l) => /^ +d\n?e$/.test(l)));
      expect(chat.sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("lists Shift+Enter only in a terminal that tells it apart", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ size: [60, 30] });
      yield* chat.press("\u0010keys\r");
      yield* chat.renders("the keys", () => chat.text().includes("Chat keys"));
      expect(chat.text()).toContain("Ctrl+J");
      expect(chat.text()).not.toContain("Shift+Enter");
      for (const key of [/Enter +Send/, /Tab +Indent/, /Ctrl\+L\/End +Jump to latest/, /Esc +Back/])
        expect(chat.text()).toMatch(key);
      yield* chat.press("\u001B");
      yield* chat.renders("the search", () => chat.text().includes("› keys"));
      yield* chat.press("\u001B");
      yield* chat.renders("the Chat", () => !/Chat keys|› keys/.test(chat.text()));
      yield* chat.press("\u001B[120;1u");
      yield* chat.press("\u001B[112;5u");
      yield* chat.renders("the palette", () => chat.text().includes("Find a Thread"));
      yield* chat.press("keys\r");
      yield* chat.renders("the keys", () => chat.text().includes("Chat keys"));
      expect(chat.text()).toMatch(/Shift\+Enter +New line/);
    }).pipe(Effect.scoped),
  );
});

describe("Chat's reading position", () => {
  const wheel = "\u001B[<64;5;5M";

  it.effect.each([
    ["empty", 0],
    ["short", 3],
    // 20 rows less the title, two rules, the prompt, its closing rule and the keys, and the name.
    ["an exact fit", 13],
  ] as const)("keeps following when everything fits: %s", ([, count]) =>
    Effect.gen(function* () {
      const items = count ? [steps(count)] : [];
      const chat = yield* openChat({ items });
      const last = count ? `Step ${count}.` : "No conversation recorded";
      yield* chat.renders("the history", () => chat.text().includes(last));
      const before = chat.lines();
      for (const key of [wheel, wheel + wheel, KEYS.pageUp, "\u001B[1;5A"]) yield* chat.press(key);
      yield* chat.press("x");
      yield* chat.renders("a later frame", () => chat.draft() === "x");
      expect(chat.lines().slice(0, 16)).toEqual(before.slice(0, 16));
      expect(chat.text()).not.toContain("latest");
      yield* chat.save(said("more", 2, "New line.\n".repeat(30) + "The end."));
      yield* chat.renders("the live output", () => chat.text().includes("The end."));
    }).pipe(Effect.scoped),
  );

  it.effect("follows again once a resize fits everything", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(30)] });
      yield* chat.renders("the end", () => chat.text().includes("Step 30."));
      yield* chat.press(KEYS.pageUp);
      yield* chat.renders("a jump", () => /Jump to latest · \d+ lines/.test(chat.text()));
      yield* chat.resize(60, 45);
      yield* chat.renders("everything", () => chat.text().includes("Step 1."));
      yield* chat.renders("no jump", () => !chat.text().includes("latest"));
      yield* chat.resize(60, 20);
      yield* chat.renders("the end again", () => chat.text().includes("Step 30."));
      yield* chat.save(said("more", 2, "The end."));
      yield* chat.renders("the live output", () => chat.text().includes("The end."));
    }).pipe(Effect.scoped),
  );

  it.effect("still loads earlier history from a transcript that fits", () =>
    Effect.gen(function* () {
      let asked = 0;
      // Chat drops a scroll while a page is on its way, so the third is held until it is seen.
      const third = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => third.resolve()));
      const chat = yield* openChat({
        items: [steps(3)],
        page: async () => {
          asked++;
          const page = asked;
          if (page === 3) await third.promise;
          const items = page === 4 ? [said("old", 0, "Long ago.\n".repeat(40))] : [];
          return [
            { type: "native", session: "s", items, ...(page < 4 ? { before: "p" + page } : {}) },
          ];
        },
      });
      // Chat looks a few pages back by itself to fill the screen. The rest waits for the reader.
      yield* chat.renders(
        "the third page loading",
        () => asked === 3 && chat.text().includes("Loading older history"),
      );
      third.resolve();
      yield* chat.renders("the first pages", () => !chat.text().includes("Loading older history"));
      expect(asked).toBe(3);
      yield* chat.press(wheel);
      yield* chat.renders("the old answer above", () => chat.text().includes("Long ago."));
      expect(chat.text()).toContain("Step 3.");
      expect(chat.text()).not.toContain("latest");
      yield* chat.press(KEYS.pageUp);
      yield* chat.renders("somewhere to jump", () => chat.text().includes("Jump to latest"));
    }).pipe(Effect.scoped),
  );

  it.effect("holds the place behind the key list while newer history arrives", () =>
    Effect.gen(function* () {
      const entry = (i: number) => said("e" + i, i, `Entry ${i}.`);
      const chat = yield* openChat({
        items: Array.from({ length: 230 }, (_, i) => entry(i)),
        size: [60, 40],
      });
      yield* chat.renders("the end", () => chat.text().includes("Entry 229."));
      for (let i = 0; i < 3; i++) {
        const before = chat.text();
        yield* chat.press(KEYS.pageUp);
        yield* chat.renders("older entries", () => chat.text() !== before);
      }
      const first = /Entry \d+\./.exec(chat.text())![0];
      yield* chat.press("\u0010keys\r");
      yield* chat.renders("the keys", () => chat.text().includes("Chat keys"));
      yield* chat.tail(...Array.from({ length: 40 }, (_, i) => entry(i + 300)));
      yield* chat.press("\u001B");
      yield* chat.renders("the search", () => chat.text().includes("› keys"));
      yield* chat.press("\u001B");
      yield* chat.renders("the Chat", () => !/Chat keys|› keys/.test(chat.text()));
      expect(/Entry \d+\./.exec(chat.text())![0]).toBe(first);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["Ctrl+L", "\f"],
    ["Ctrl+End", "\u001B[1;5F"],
    ["a click", null],
  ] as const)("jumps to latest on %s and keeps the draft", ([, key]) =>
    Effect.gen(function* () {
      for (const width of [60, 24]) {
        const chat = yield* openChat({ items: [steps(60)], size: [width, 14] });
        yield* chat.renders("the end", () => chat.text().includes("Step 60."));
        yield* chat.press("My draft");
        yield* chat.press(KEYS.pageUp);
        const jump = () => chat.lines().findIndex((line) => /↓ .*(Ctrl\+L|\^L)/.test(line));
        yield* chat.renders("the jump", () => jump() > 0);
        const shown = Number(/Step (\d+)\./.exec(chat.lines()[jump() - 1]!)![1]);
        expect(chat.lines()[jump()]).toMatch(new RegExp(`\\b${60 - shown}\\b`));
        if (key) yield* chat.press(key);
        else yield* chat.click(chat.lines()[jump()]!.indexOf("↓") + 1, jump() + 1);
        yield* chat.renders("the end again", () => chat.text().includes("Step 60."));
        expect(jump()).toBe(-1);
        expect(chat.draft()).toBe("My draft");
      }
    }).pipe(Effect.scoped),
  );
});

describe("the way back", () => {
  it.effect("is the label itself, as on a tab, and keeps a typed draft", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      expect(chat.lines()[0]!.indexOf("‹ Fleet")).toBe(2);
      for (const column of [2, 10]) yield* chat.click(column, 1);
      yield* chat.press("x");
      yield* chat.renders("still in Chat", () => chat.draft() === "x");
      yield* chat.click(9, 1);
      yield* chat.renders("the Fleet", () => chat.selectedLine() !== undefined);
      expect(chat.selectedLine()).toContain("reader");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the draft again", () => chat.draft() === "x");
    }).pipe(Effect.scoped),
  );
});

describe("what the Thread is doing", () => {
  const WORKING = new RegExp(`^ *${SPINNER.source} Working$`);
  type Opened = Effect.Success<ReturnType<typeof openChat>>;
  /** Where the line right above the composer's upper rule is. */
  const aboveIndex = (chat: Opened) => chat.lines().findIndex((line) => /^ *›/.test(line)) - 2;
  const above = (chat: Opened) => chat.lines()[aboveIndex(chat)] ?? "";
  const work = (chat: Opened) =>
    Effect.gen(function* () {
      yield* chat.turn("working");
      yield* chat.renders("the spinner", () => WORKING.test(above(chat)));
    });
  /** The conversation's rows, under the header and above the activity. */
  const shown = (chat: Opened) =>
    chat
      .lines()
      .slice(2, aboveIndex(chat))
      .map((line) => line.trim());

  it.effect("has one blank row above it, and none below", () =>
    Effect.gen(function* () {
      const ping = { ...said("ping", 2, "ping"), kind: "message", author: "human" } as const;
      const chat = yield* openChat({ items: [steps(30), ping] });
      yield* chat.renders("the end", () => above(chat).includes("┃ ping"));
      const idle = chat.lines();
      yield* work(chat);
      expect(shown(chat).slice(-3)).toEqual([expect.stringMatching(/^┃ You /), "┃ ping", ""]);
      expect(chat.lines().slice(-4)).toEqual(idle.slice(-4));
      yield* chat.turn("idle");
      yield* chat.renders("no activity", () => above(chat).includes("┃ ping"));
      expect(chat.lines()).toEqual(idle);
    }).pipe(Effect.scoped),
  );

  it.effect("waits in the last row, and moves nothing else", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(30)] });
      yield* chat.renders("the end", () => above(chat).includes("Step 30."));
      const idle = chat.lines();
      const last = () => chat.lines().at(-1)!;
      for (const before of ["working", "idle"] as const) {
        yield* chat.turn(before);
        yield* chat.renders(before, () => WORKING.test(above(chat)) === (before === "working"));
        yield* chat.turn("waiting");
        yield* chat.renders("the wait", () => /^ {2}◐ Waiting +ctrl\+p commands$/.test(last()));
        expect(chat.lines().slice(1, -1)).toEqual(idle.slice(1, -1));
        expect(last()).toHaveLength(idle.at(-1)!.length);
      }
      // It is no button, and the hint beside it still is.
      const waiting = last();
      yield* chat.click(4, 20);
      yield* chat.press("My draft");
      yield* chat.renders("the draft", () => chat.draft() === "My draft");
      expect(last()).toBe(waiting);
      yield* chat.click(last().indexOf("ctrl+p commands") + 1, 20);
      yield* chat.renders("the palette", () => chat.text().includes("Find a Thread"));
      yield* chat.press("keys\r");
      yield* chat.renders("the keys", () => chat.text().includes("Chat keys"));
      expect(last()).not.toContain("Waiting");
      yield* chat.press("\u001B");
      yield* chat.renders("the search", () => chat.text().includes("› keys"));
      yield* chat.press("\u001B");
      yield* chat.renders(
        "the wait again",
        () => last().includes("◐ Waiting") && !chat.text().includes("› keys"),
      );
      yield* chat.turn("idle");
      yield* chat.renders("no wait", () => !last().includes("Waiting"));
      expect(chat.lines().slice(1, 16)).toEqual(idle.slice(1, 16));
    }).pipe(Effect.scoped),
  );

  describe("under typed blank lines in a pane too narrow for the bar", () => {
    const open = (text: string) =>
      Effect.gen(function* () {
        const ping = { ...said("ping", 2, text), kind: "message", author: "human" } as const;
        const chat = yield* openChat({ items: [steps(30), ping], size: [22, 14] });
        yield* chat.renders("the end", () => chat.text().includes("ping"));
        return chat;
      });

    it.effect("adds no second blank row", () =>
      Effect.gen(function* () {
        const chat = yield* open("ping\n");
        yield* work(chat);
        expect(shown(chat).slice(-2)).toEqual(["ping", ""]);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the place of someone reading a row up", () =>
      Effect.gen(function* () {
        const chat = yield* open("ping\n\n\n");
        const end = chat.lines()[2];
        yield* chat.press("\u001B[1;5A");
        yield* chat.renders("a row up", () => chat.lines()[2] !== end);
        const top = chat.lines().slice(2, 8);
        yield* work(chat);
        expect(chat.lines().slice(2, 8)).toEqual(top);
        yield* chat.save(said("more", 3, "More.\n\nLines."));
        yield* chat.press("x");
        yield* chat.renders("the draft", () => chat.draft() === "x");
        expect(chat.lines().slice(2, 8)).toEqual(top);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a selection, and parts the activity from text further up", () =>
      Effect.gen(function* () {
        const chat = yield* open("ping\n\n\n");
        const row = chat.lines().findIndex((line) => line.includes("ping")) + 1;
        yield* chat.hold(1, row);
        yield* chat.drag(20, row);
        yield* chat.renders("the selection", () => chat.text().includes("^G copy"));
        yield* work(chat);
        expect(chat.text()).toContain("^G copy");
        yield* chat.press("\u0007");
        yield* chat.renders("the copy", () => chat.copied().length > 0);
        expect(chat.copied()).toEqual(["ping"]);
        yield* chat.press(KEYS.pageUp);
        yield* chat.renders("earlier steps", () => !chat.text().includes("ping"));
        expect(shown(chat).slice(-2)).toEqual([expect.stringMatching(/^Step \d+\.$/), ""]);
      }).pipe(Effect.scoped),
    );
  });

  it.effect("takes no press on its blank row for the conversation", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(30)] });
      yield* work(chat);
      const gap = aboveIndex(chat);
      yield* chat.hold(3, gap);
      yield* chat.drag(20, gap - 2);
      yield* chat.press("x");
      yield* chat.renders("the draft", () => chat.draft() === "x");
      expect(chat.frames().some((frame) => frame.includes("^G copy"))).toBe(false);
      // A drag that ends there still reaches the last line.
      yield* chat.hold(3, gap - 2);
      yield* chat.drag(20, gap);
      yield* chat.renders("the selection", () => chat.text().includes("^G copy"));
      yield* chat.press("\u0007");
      yield* chat.renders("the copy", () => chat.copied().length > 0);
      expect(chat.copied()).toEqual(["Step 29.\nStep 30."]);
    }).pipe(Effect.scoped),
  );

  it.effect("spins while the Thread works, and takes no row once it is idle", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(30)] });
      yield* chat.renders("the end", () => chat.text().includes("Step 30."));
      expect(above(chat)).toContain("Step 30.");
      yield* chat.press("My draft");
      yield* chat.renders("the draft", () => chat.draft() === "My draft");
      const idle = chat.lines();

      yield* work(chat);
      expect(above(chat).indexOf("Working")).toBe(4);
      expect(chat.lines()[0]).toMatch(/working$/);
      expect(chat.lines()).toHaveLength(20);
      // The composer and the keys under it stay where they were.
      expect(chat.lines().slice(-4)).toEqual(idle.slice(-4));
      expect(chat.text()).toContain("Step 30.");
      const first = above(chat);
      yield* chat.renders("the next frame", () => above(chat) !== first);
      expect(above(chat)).toMatch(WORKING);

      yield* chat.turn("idle");
      yield* chat.renders("no activity", () => !chat.text().includes("Working"));
      expect(chat.lines()).toEqual(idle);
    }).pipe(Effect.scoped),
  );

  it.effect("shows no work for a Message until the Daemon reports some", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("ping");
      yield* chat.renders("the draft", () => chat.draft() === "ping");
      yield* chat.press(KEYS.enter);
      yield* chat.renders("the Message", () => chat.text().includes("┃ ping"));
      expect(chat.text()).not.toContain("Working");
      yield* work(chat);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the place of someone reading earlier history", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(60)] });
      yield* chat.renders("the end", () => chat.text().includes("Step 60."));
      yield* chat.press(KEYS.pageUp);
      yield* chat.renders("the jump", () => chat.text().includes("Jump to latest"));
      const top = chat.lines().slice(2, 10);
      yield* work(chat);
      expect(chat.lines().slice(2, 10)).toEqual(top);
      const rule = chat.lines().findIndex((line) => line.includes("Jump to latest"));
      yield* chat.click(chat.lines()[rule]!.indexOf("↓") + 1, rule + 1);
      yield* chat.renders("the end again", () => chat.text().includes("Step 60."));
      yield* chat.press(KEYS.pageUp);
      yield* chat.renders("the jump again", () => chat.text().includes("Jump to latest"));
      const reading = chat.lines().slice(2, 10);
      yield* chat.turn("idle");
      yield* chat.renders("no activity", () => !chat.text().includes("Working"));
      expect(chat.lines().slice(2, 10)).toEqual(reading);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a selection, and what it copies, when work starts and ends", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(30)] });
      yield* chat.renders("the end", () => chat.text().includes("Step 30."));
      const row = chat.lines().findIndex((line) => line.includes("Step 30.")) + 1;
      yield* chat.hold(3, row - 1);
      yield* chat.drag(20, row);
      yield* chat.renders("the selection", () => chat.text().includes("^G copy"));
      for (const state of ["working", "idle"] as const) {
        yield* chat.turn(state);
        yield* chat.renders(state, () => WORKING.test(above(chat)) === (state === "working"));
        const before = chat.copied().length;
        yield* chat.press("\u0007");
        yield* chat.renders("the copy", () => chat.copied().length > before);
        expect(chat.copied().at(-1)).toBe("Step 29.\nStep 30.");
        yield* chat.renders("no selection", () => !chat.text().includes("^G copy"));
        const at = chat.lines().findIndex((line) => line.includes("Step 30.")) + 1;
        yield* chat.hold(3, at - 1);
        yield* chat.drag(20, at);
        yield* chat.renders("the selection again", () => chat.text().includes("^G copy"));
      }
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["working", "idle"],
    ["idle", "working"],
  ] as const)("selects from the line pressed when the Thread turns %s mid-press", ([to, from]) =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(30)] });
      yield* chat.turn(from);
      const shows = (state: string) => WORKING.test(above(chat)) === (state === "working");
      yield* chat.renders(from, () => chat.text().includes("Step 30.") && shows(from));
      const rowOf = (text: string) => chat.lines().findIndex((line) => line.includes(text)) + 1;
      yield* chat.hold(3, rowOf("Step 27."));
      yield* chat.turn(to);
      yield* chat.renders(to, () => shows(to));
      yield* chat.drag(20, rowOf("Step 29."));
      yield* chat.renders("the selection", () => chat.text().includes("^G copy"));
      yield* chat.press("\u0007");
      yield* chat.renders("the copy", () => chat.copied().length > 0);
      expect(chat.copied()).toEqual(["Step 27.\nStep 28.\nStep 29."]);
    }).pipe(Effect.scoped),
  );

  it.effect("selects up into a line that work gives back mid-press", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(30)], size: [60, 9] });
      yield* chat.renders("the end", () => chat.text().includes("Step 30."));
      yield* work(chat);
      const rowOf = (text: string) => chat.lines().findIndex((line) => line.includes(text)) + 1;
      expect(rowOf("Step 28.")).toBe(0);
      yield* chat.hold(20, rowOf("Step 30."));
      yield* chat.turn("idle");
      yield* chat.renders("the line above", () => rowOf("Step 28.") > 0);
      const idle = chat.lines();
      yield* chat.drag(3, rowOf("Step 28."));
      yield* chat.renders("the selection", () => chat.text().includes("^G copy"));
      expect(chat.lines().slice(0, -1)).toEqual(idle.slice(0, -1));
      yield* chat.press("\u0007");
      yield* chat.renders("the copy", () => chat.copied().length > 0);
      expect(chat.copied()).toEqual(["Step 28.\nStep 29.\nStep 30."]);
    }).pipe(Effect.scoped),
  );

  it.effect("stays still while the Thread waits, and says for what only when that is known", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      const footer = () => chat.lines().at(-1)!.replace("ctrl+p commands", "").trim();
      yield* chat.turn("waiting");
      yield* chat.renders("the wait", () => footer() === "◐ Waiting");
      const frames = chat.frames().length;
      // Several frames of the spinner, had there been one.
      yield* realDeadline(300);
      expect(chat.frames()).toHaveLength(frames);
      const wait = (id: string, ...command: string[]) => ({
        id,
        command,
        startedAt: "2026-12-04T12:00:00Z",
        timeoutMs: null,
        logPath: "/tmp/" + id,
      });
      const one = wait("a", "gh", "pr", "checks", "12");
      yield* chat.turn("waiting", { waits: [one] });
      yield* chat.renders("the command", () => footer() === "◐ Waiting for gh pr checks 12");
      yield* chat.turn("waiting", { waits: [one, wait("b", "vp", "test")] });
      yield* chat.renders("several waits", () => footer() === "◐ Waiting");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["interrupted", "cut-off", {}],
    ["blocked on an approval", "blocked-on-approval", {}],
    ["archived", "working", { archivedAt: "2026-12-04T12:00:00Z" }],
  ] as const)("shows nothing for a Thread that is %s", ([, state, fields]) =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* work(chat);
      yield* chat.turn(state, fields);
      yield* chat.renders("no activity", () => !/Working|Waiting/.test(chat.text()));
    }).pipe(Effect.scoped),
  );

  it.effect("claims no work once the history connection is lost", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* work(chat);
      yield* chat.lose("Chat disconnected");
      yield* chat.renders("the loss", () => chat.text().includes("Chat disconnected"));
      expect(chat.lines()[0]).toMatch(/offline$/);
      expect(chat.text()).not.toContain("Working");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [60, 7, ["Step 30."]],
    [60, 8, ["Step 29.", "Step 30."]],
    [60, 9, ["Step 29.", "Step 30.", ""]],
    [24, 10, ["Step 28.", "Step 29.", "Step 30.", ""]],
    [16, 7, ["Step 30."]],
  ] as const)("fits a pane of %i by %i, where the blank row goes first", ([columns, rows, text]) =>
    Effect.gen(function* () {
      const chat = yield* openChat({ items: [steps(30)], size: [columns, rows] });
      yield* chat.renders("the end", () => chat.text().includes("Step 30."));
      yield* work(chat);
      expect(shown(chat)).toEqual(text);
      expect(chat.lines()).toHaveLength(rows);
      // With no room for both, the conversation and the draft come first.
      yield* chat.press("a\nb\nc");
      yield* chat.renders("the draft", () =>
        chat.lines().some((line) => /^ *(?:›|↑)? *c$/.test(line)),
      );
      expect(chat.text()).toContain("Step 30.");
      expect(chat.lines()).toHaveLength(rows);
      // A hint shows whole or not at all.
      expect(chat.lines().at(-1)!.trim()).toMatch(/^ctrl\+p(?: commands)?$/);
    }).pipe(Effect.scoped),
  );
});

describe("the palette's hint", () => {
  it.effect("opens the palette on a click", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ size: [60, 30] });
      yield* chat.press("My draft");
      yield* chat.renders("the draft", () => chat.draft() === "My draft");
      const line = () => chat.lines().at(-1)!;
      expect(line()).toMatch(/ctrl\+p commands$/);
      const column = line().indexOf("ctrl+p commands") + 1;
      // Its right end lines up with the title's status.
      expect(line()).toHaveLength(chat.lines()[0]!.length);
      for (const at of [column - 1, column + 15]) yield* chat.click(at, 30);
      yield* chat.press("!");
      yield* chat.renders("still in Chat", () => chat.draft() === "My draft!");
      yield* chat.click(column + 5, 30);
      yield* chat.renders("the palette", () => chat.text().includes("Find a Thread"));
      yield* chat.press("\u001B");
      yield* chat.renders("the palette gone", () => !chat.text().includes("Find a Thread"));
      yield* chat.renders("the draft again", () => chat.draft() === "My draft!");
    }).pipe(Effect.scoped),
  );

  it.effect("leaves ? to the draft, even an empty one", () =>
    Effect.gen(function* () {
      const chat = yield* openChat();
      yield* chat.press("?");
      yield* chat.renders("the draft", () => chat.draft() === "?");
      expect(chat.text()).not.toContain("Chat keys");
    }).pipe(Effect.scoped),
  );

  it.effect("stays beside the keys on a narrow screen, where an error takes the upper rule", () =>
    Effect.gen(function* () {
      const chat = yield* openChat({ size: [16, 7] });
      yield* chat.press("a\nb");
      yield* chat.renders("the draft", () => chat.lines().some((line) => line.trim() === "b"));
      yield* chat.press("\u001B[200~" + "x".repeat(200_000) + "\u001B[201~");
      yield* chat.renders("the error", () => chat.lines()[1]!.includes("×"));
      // All 14 cells, where the keys would have left it a few.
      expect(chat.lines()[1]!.trim()).toMatch(/^× .{11}…$/);
      expect(chat.lines().at(-1)!.trim()).toBe("ctrl+p");
      yield* chat.resize(24, 7);
      yield* chat.renders("the wider pane", () => chat.lines()[1]?.length === 23);
      yield* chat.press("\u0010keys\r");
      yield* chat.renders("the keys", () => chat.text().includes("Chat keys"));
      expect(chat.lines().at(-1)!.trim()).toBe("Esc close  ↑↓   ctrl+p");
    }).pipe(Effect.scoped),
  );
});
