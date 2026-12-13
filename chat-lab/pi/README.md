# pi-tui

From the lab checkout, install the root dependencies, then run these commands on Node 24.

```sh
(cd chat-lab/pi && vp i)
node chat-lab/pi/main.mjs
```

Press `i`, Down and Enter. Type or paste, use Ctrl+J for a newline, PgUp and PgDn to scroll, Enter to send locally, Esc to return, Ctrl+C to quit. This is a synthetic demonstration. No account, Daemon or harness is involved. Dragging selects text locally. Automatic clipboard writes are disabled.

## Evidence

```sh
node chat-lab/pi/check.mjs
(cd chat-lab/measure && vp i)
capture=$(mktemp)
python3 chat-lab/measure/ptyrun.py 1 pi > "$capture"
node chat-lab/measure/replay.mjs "$capture"
```

The PTY smoke run on Node 24.23.0, macOS arm64, matched every replay checkpoint with the shared 10,000-record scenario, including 48×22 → 114×31 → 42×20, send, Esc, reopen and return. Exit status was 0. The last bytes restored mouse, wrap, cursor, keyboard, paste and the main screen. Replay establishes terminal writes, with no claim about display latency.

The timing run uses the shared editor and viewport to keep workloads comparable. The separate check renders Regent’s real `treeRows`, `rowLines`, `inboxRows` and `inboxLines` at 42 → 120 → 25 columns, with synthetic data through a fake terminal. It exercises the library’s own Markdown, Editor, text selection, ScrollView and screen restoration. Copy is routed to memory. No OS clipboard read or write occurs.

- A partial bold span renders before the closing markers arrive. The completed span styles correctly. Dragging over the double-width cells in 東京 selects both characters. Editor handles CRLF, a combining accent, a joined emoji and a two-cell glyph. In a seven-column editor containing `abc 東`, Left and Right move the caret from cell 6 to 4 to 6, counting from zero.
- The editor reserves a cursor cell, supports mouse positioning and collapses large pastes. It also inserts a space before a pasted `/bar` after `foo` and trims and clears the draft before its submit callback. For exact delivery and retry, intercept submission, retain the expanded text and reset only after acceptance.
- Scrolling away from the end held its position during append. Prepending one paragraph shifted the top from item 5 to item 4 at offset 10. Narrowing then exposed item 3 at that offset. Preserve a record identifier and source offset and recompute the viewport after reflow, as in the pinned t3code `timelineScrollAnchoring.ts` position model. Limit work to loaded pages because ScrollView renders a bounded child only if the application supplies one.
- `TuiAltScreen` normally prints the whole document into main-screen scrollback on exit. Pass `preserveScreen: true`, opt out of default OSC 52 copy-on-select, avoid inherited `PI_TUI_WRITE_LOG`, and filter terminal controls in untrusted text before rendering.

## Cost to adopt

[pi-tui](https://github.com/earendil-works/pi/tree/main/packages/tui) 1.10.0 is MIT, ESM, Node ≥22.19, with three direct runtime dependencies. Its package includes native platform helpers, loaded on demand for platform features. The scenario requires no native build, paid agent or FFI flag. The pinned package’s README, `dist/tui-alt-screen.js`, `dist/terminal.js`, `dist/components/{editor,markdown,scroll-view}.js` and `dist/native-platform.js` are the primary sources for these behaviors.

The full-screen renderer offers differential updates, built-in mouse selection, search, an IME cursor marker, Markdown and a mockable terminal. Only one library should own process input and output. Adopting it across the TUI would require replacing Ink’s React hook lifecycle, layout and existing test renderer while keeping most pure row helpers. The current `line.ts` also imports Ink. Reusing Markdown as a pure string renderer under Ink is feasible, with a width and style adapter. Attempting to start a second terminal renderer inside the existing React app risks conflicting raw modes, keyboard negotiation and cleanup. The native scroll and submit findings above still require application logic with either approach.
