// Synthetic probe, no stdin, stdout rendering, external clipboard, session or Daemon.
import * as NodeAssert from "node:assert/strict";
import {
  CURSOR_MARKER,
  Editor,
  Markdown,
  ScrollView,
  TuiAltScreen,
  VStack,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { treeRows } from "../../src/tui/fleetModel.ts";
import { rowLines } from "../../src/tui/rows.ts";
import { inboxLines, inboxRows, noDetails } from "../../src/tui/inbox.ts";
import { thread, item, NOW } from "../../test/tuiSample.ts";

const threads = [
  thread("compiler", { state: "working", harness: "pi" }),
  thread("東京", { parent: "compiler", attention: 1 }),
];
const attention = [item(threads[1], "Which index?", "press r", "question-unanswered")];
const tree = treeRows(
  { loaded: true, threads, attention },
  {
    project: null,
    collapsed: new Set(),
    collapsedProjects: new Set(),
    expandedSettled: new Set(),
  },
);
const inbox = inboxRows({ threads, attention, showRead: false, details: noDetails, project: null });
const draw = (line) =>
  line.map((seg) => (seg.bold ? "\x1b[1m" + seg.text + "\x1b[0m" : seg.text)).join("");
const fleetView = {
  invalidate() {},
  render(width) {
    const opts = { width, now: NOW, threads, selected: "東京" };
    return [
      ...rowLines(tree, opts).map(draw),
      ...inboxLines(inbox, {
        ...opts,
        selected: inbox[0].key,
        details: noDetails,
      }).map((row) => draw(row.line)),
    ];
  },
};
const output = [];
let copied;
const terminal = {
  columns: 42,
  rows: 13,
  kittyProtocolActive: false,
  start(input, resize) {
    this.input = input;
    this.resize = resize;
  },
  write(data) {
    output.push(data);
  },
  hideCursor() {},
  showCursor() {},
  stop() {},
};
const ui = new TuiAltScreen(terminal, false, undefined, {
  copyOnSelect: false,
  copySelection: async (text) => {
    copied = text;
    return true;
  },
});
const screen = () => {
  ui.renderNow();
  return ui
    .getScreenLines()
    .map(stripTerminalSequences)
    .map((x) => x.trimEnd());
};
ui.addChild(fleetView);
ui.start();
try {
  for (const columns of [42, 120, 25]) {
    terminal.columns = columns;
    terminal.resize();
    const rows = screen();
    NodeAssert.ok(rows.some((line) => line.includes("compiler")));
    NodeAssert.equal(rows.filter((line) => line.includes("東京")).length, 2);
    NodeAssert.ok(rows.every((line) => visibleWidth(line) <= columns));
    if (columns === 120) NodeAssert.ok(rows.some((line) => line.includes("Which index?")));
  }
  const passthrough = (s) => s;
  const mdTheme = Object.fromEntries(
    "heading link linkUrl code codeBlock codeBlockBorder quote quoteBorder hr listBullet bold italic strikethrough underline"
      .split(" ")
      .map((key) => [key, passthrough]),
  );
  mdTheme.bold = (text) => "\x1b[1m" + text + "\x1b[22m";
  const md = new Markdown("", 0, 0, mdTheme);
  const editor = new Editor(ui, { borderColor: passthrough, selectList: {} });
  const history = new ScrollView(md, { primary: true, follow: "end", scrollbar: "hidden" });
  ui.setLayoutRoot(new VStack([{ component: history, basis: 0, grow: 1, minSize: 1 }, editor]));
  ui.setFocus(editor);
  md.setText("Answer **東京");
  NodeAssert.ok(screen().some((line) => line.includes("東京")));
  md.setText("Answer **東京**\n\n- rebuilt\n- checked");
  NodeAssert.equal(screen()[0], "Answer 東京");
  NodeAssert.ok(md.render(25)[0].includes("\x1b[1m東京"));
  terminal.input("\x1b[<0;8;1M");
  terminal.input("\x1b[<32;10;1M");
  terminal.input("\x1b[<0;10;1m");
  NodeAssert.ok(ui.hasActiveSelection());
  NodeAssert.equal(copied, undefined);
  NodeAssert.ok(await ui.copyActiveSelectionToClipboard());
  NodeAssert.equal(copied, "東京");
  ui.resetTextSelection();
  ui.stop({ preserveScreen: true });
  ui.start();
  const paste = (s) => terminal.input("\x1b[200~" + s + "\x1b[201~");
  paste("a\r\n東👩‍💻e\u0301");
  NodeAssert.equal(editor.getExpandedText(), "a\n東👩‍💻e\u0301");
  terminal.input("\x7f");
  terminal.input("\x7f");
  NodeAssert.equal(editor.getExpandedText(), "a\n東");
  editor.setText("abc 東");
  const cursorCell = (w) =>
    editor
      .render(w)
      .flatMap((line) =>
        line.includes(CURSOR_MARKER) ? [visibleWidth(line.split(CURSOR_MARKER)[0])] : [],
      )[0];
  NodeAssert.equal(cursorCell(7), 6);
  terminal.input("\x1b[D");
  NodeAssert.equal(cursorCell(7), 4);
  terminal.input("\x1b[C");
  NodeAssert.equal(cursorCell(7), 6);
  terminal.columns = 7;
  terminal.resize();
  screen();
  terminal.input("\x1b[<0;6;12M");
  terminal.input("\x1b[<0;6;12m");
  NodeAssert.equal(cursorCell(7), 4);
  editor.setText("foo");
  paste("/bar");
  NodeAssert.equal(editor.getText(), "foo /bar");
  editor.setText("");
  const longPaste = Array.from({ length: 20 }, (_, i) => "item" + i).join("\n");
  paste(longPaste);
  NodeAssert.ok(editor.getText().startsWith("[paste "));
  NodeAssert.equal(editor.getExpandedText(), longPaste);
  let sent;
  editor.onSubmit = (value) => {
    sent = value;
  };
  terminal.input("\r");
  NodeAssert.equal(sent, longPaste);
  NodeAssert.equal(editor.getText(), "");
  editor.setText("  padded \n");
  terminal.input("\r");
  NodeAssert.equal(sent, "padded");
  // Numerical scrolling holds appends. Reflow or a prepended page moves the visible item.
  const items = Array.from({ length: 50 }, (_, i) => "item " + i + " / 0123456789");
  terminal.columns = 60;
  terminal.resize();
  md.setText(items.join("\n\n"));
  screen();
  NodeAssert.ok(history.isFollowingEnd);
  history.scrollTo(10);
  const before = screen()[0];
  md.setText([...items, "new end"].join("\n\n"));
  NodeAssert.equal(screen()[0], before);
  md.setText(["new top", ...items, "new end"].join("\n\n"));
  const after = screen()[0];
  NodeAssert.match(before, /^item 5 /);
  NodeAssert.match(after, /^item 4 /);
  terminal.columns = 17;
  terminal.resize();
  const resized = screen().find((line) => line.startsWith("item "));
  NodeAssert.ok(!resized.startsWith("item 4 "));
  NodeAssert.equal(history.scrollTop, 10);
  console.log(
    "Prepend repro",
    JSON.stringify({
      before: before.slice(0, 6),
      after: after.slice(0, 6),
      resized: resized.slice(0, 6),
      offset: history.scrollTop,
    }),
  );
} finally {
  ui.stop({ preserveScreen: true });
}
NodeAssert.ok(output.join("").includes("\x1b[?1049l"));
NodeAssert.ok(!output.join("").includes("\x1b]52;"));
console.log(
  "Regent projections, Markdown stream, selection, multiline paste, Unicode caret, scroll and cleanup verified.",
);
