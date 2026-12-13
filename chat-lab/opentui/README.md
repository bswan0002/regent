# OpenTUI Core

From the lab worktree, install the root dependencies first. Then run the following commands.

```sh
cd chat-lab/opentui
vp i
bun main.mjs
bun probe.mjs
```

For Node 26.4+ use `node --experimental-ffi main.mjs` and `node --experimental-ffi probe.mjs`. To try a standalone executable run `mkdir -p scratch && bun build --compile main.mjs --outfile scratch/otui && ./scratch/otui`. Press i, Down, Enter, Page Up, Page Down. Ctrl-J adds a line, Enter sends to synthetic history, Esc returns and Ctrl-C quits.

Core 0.9.17 uses a Zig native library distributed per platform. Regent’s Node 24.23.0 rejected the FFI flag and failed to initialize the native renderer without it. On macOS arm64, Node 26.15.0 with the flag and Bun 1.4.5 ran the spike. Both and the 98 MiB Bun executable passed the PTY path above with a multiline Japanese paste, width 42 → 118 → 43 while reading, restored Inbox selection and alternate-screen teardown. These were terminal writes replayed into xterm. For timings use the shared benchmark. Resize debounce is 1 ms because zero selects the library's 100 ms fallback.

The shared model drives one selectable styled viewport at up to 60 fps. A separate native-frame probe passed on Node 26 and Bun. It draws Regent's actual Fleet and Inbox row builders from synthetic data alongside streaming Markdown, then tests drag selection, grapheme deletion, Shift-Left over a wide glyph, submit, newline, paste and resizing. Set textarea selection occupancy to `boundary` for standard editor behavior. The default cell mode also selected the emoji to the right of the caret.

Core's in-memory tests and built-in editor are strong. Retaining the current runtime would require another process or separately shipping a compiled UI. Mounting Core instead of Ink in process requires changing the runtime contract and porting the screen owner, input, mouse and view components. Existing line builders can carry over, though some still load Ink. This probe does not run a Daemon.

[Runtime and platform support](https://opentui.com/docs/getting-started/runtime-support/), [testing examples](https://opentui.com/docs/core-concepts/testing/), [textarea](https://opentui.com/docs/components/textarea/) and [source at the npm revision](https://github.com/anomalyco/opentui/tree/cb9e089dc7df546336f04580886bb3277e4ac7bd/packages/core/src).
