// Outside the timed scenario. Drive the real Regent row builders and OpenTUI's own editor.
import * as NodeAssert from "node:assert/strict";
import { createTestRenderer } from "@opentui/core/testing";
import { TextRenderable, TextareaRenderable, MarkdownRenderable, SyntaxStyle } from "@opentui/core";
import { inboxRows, inboxLines, noDetails } from "../../src/tui/inbox.ts";
import { treeRows } from "../../src/tui/fleetModel.ts";
import { rowLines } from "../../src/tui/rows.ts";
import { thread, item, NOW } from "../../test/tuiSample.ts";

const setup = await createTestRenderer({ width: 60, height: 14, kittyKeyboard: true });
const { renderer, mockInput: keys } = setup;
try {
  const actor = thread("orchard", { state: "working" });
  const state = {
    loaded: true,
    threads: [actor],
    attention: [item(actor, "Index unavailable", "Check it")],
  };
  const rows = treeRows(state, {
    project: null,
    collapsed: new Set(),
    collapsedProjects: new Set(),
    expandedSettled: new Set(),
  });
  const inbox = inboxRows({ ...state, details: noDetails, showRead: false, project: null });
  const options = { width: 60, now: NOW, selected: null };
  const lines = [
    ...rowLines(rows, { ...options, threads: state.threads }),
    ...inboxLines(inbox, { ...options, details: noDetails }).map((x) => x.line),
  ];
  renderer.root.add(
    new TextRenderable(renderer, {
      height: 5,
      content: lines.map((row) => row.map((x) => x.text).join("")).join("\n"),
    }),
  );
  const md = new MarkdownRenderable(renderer, {
    height: 4,
    width: "100%",
    syntaxStyle: SyntaxStyle.create(renderer.nativeScene),
    conceal: true,
    streaming: true,
    content: "## Overview\n\n**Passing**",
  });
  renderer.root.add(md);
  let sent;
  const editor = new TextareaRenderable(renderer, {
    width: "100%",
    height: 5,
    selectionOccupancy: "boundary",
    keyBindings: [
      { name: "return", action: "submit" },
      { name: "return", shift: true, action: "newline" },
    ],
    onSubmit: () => {
      sent = editor.plainText;
    },
  });
  renderer.root.add(editor);
  editor.focus();
  await setup.renderOnce();
  NodeAssert.equal(setup.captureCharFrame().match(/orchard/g)?.length, 2);
  NodeAssert.match(setup.captureCharFrame(), /Overview/);
  md.content += " now";
  await keys.pasteBracketedText("Checks\n東京e\u0301👋");
  await setup.renderOnce();
  NodeAssert.match(setup.captureCharFrame(), /Passing now/);
  NodeAssert.equal(editor.logicalCursor.col, 7);
  keys.pressArrow("left");
  keys.pressBackspace();
  NodeAssert.equal(editor.plainText, "Checks\n東京👋");
  keys.pressArrow("left", { shift: true });
  NodeAssert.equal(editor.getSelectedText(), "京");
  keys.pressKey("A");
  keys.pressEnter({ shift: true });
  keys.pressEnter();
  NodeAssert.equal(sent, "Checks\n東A\n👋");
  setup.resize(20, 14);
  await setup.renderOnce();
  setup.resize(120, 14);
  await setup.renderOnce();
  NodeAssert.equal(editor.plainText, sent);
  await setup.mockMouse.drag(0, 5, 8, 5);
  NodeAssert.equal(renderer.getSelection()?.getSelectedText(), "Overview");
} finally {
  await setup.dispose();
}
console.log("Regent rows, Markdown and textarea passed.");
