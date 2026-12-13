# Vercel tui

The [SDK quick start](https://tui-sdk.dev/docs/quick-start) and [source](https://github.com/vercel-labs/tui) offer two ways to run the same TypeScript program. This spike exercises both with the same `../scenario.mjs` as the other renderers. All data is synthetic. No Daemon, harness, authentication, network or agent server is involved at runtime.

## Run

After `vp i` at the lab checkout root, run the following from this directory. The Node path needs only the runtime dependency. The lockfile also pins an optional native toolchain as a development dependency.

```sh
vp i --prod --ignore-scripts
node app.ts
node smoke.ts
node bridge.ts
```

Use `i` to open Inbox, arrows to select and Enter or a click to open Chat. Page Up, Page Down and wheel scroll. Paste multiple lines or use Ctrl+J. Enter submits locally. Escape returns and Ctrl+C quits. `LAB_ROWS=100000 node app.ts` uses the larger fixture.

For the native build, include the compiler packages. The install script copies the host compiler into the local dependency tree. On the tested macOS arm64 host, the Apple command line tools supplied clang 17 and the linker.

```sh
vp i --ignore-scripts
node "$(realpath node_modules/scriptc/scripts/install-native.mjs)"
mkdir -p .build
export SCRIPTC_CACHE_DIR="$PWD/.build/cache"
node_modules/.bin/tui doctor
node_modules/.bin/tui check app.ts
node_modules/.bin/tui build app.ts -o .build/app
.build/app
```

To isolate the stock SDK editor and Markdown widget from the shared model, run `node native.ts` or compile `node_modules/.bin/tui build native.ts -o .build/editor` and run `.build/editor`. Treat that as a functional control only.

## Evidence

- Node 24.23.0 ran tui 0.5.0 directly. The package is ESM, Apache-2.0, and its only peer is optional. The SDK declares its API experimental. The smoke program uses the SDK's in-memory `createTestApp` with controlled time for Escape and direct reads of rendered cells, text, styles and cursor. No MCP server is needed.
- scriptc 0.5.2 produced a 1,874,976-byte arm64 executable from the shared scenario and a 1,611,976-byte widget control. The compiler reported checked dynamic operations in the shared JS model (SC6101, SC6104). The standalone lab uses its own TypeScript config. Inheriting Regent's `noUncheckedIndexedAccess` produced 211 diagnostics when building the widget control, largely in the SDK's native source. Keep the production compiler settings intact.
- Both shared builds emitted Fleet, Inbox, Chat, tool, Unicode paste and scroll updates under PTY input with 100,000 records, 36×17 → 114×31 → 36×17. Both restored the alternate screen on Ctrl+C and exited 130. These checks observe terminal writes. The lab's serial benchmark owns timing.
- `node bridge.ts` projects a synthetic question using Regent's actual `inboxRows` and `inboxLines`, paints the resulting segments and verifies that a resize clips the summary while preserving the selected name. The old module graph still brings Ink along. This probe deliberately excludes terminal ownership and the Daemon.
- Optional native graph probe `node_modules/.bin/tui check bridge.ts` took over four minutes. Its coverage report classified all 8,207 analyzed statements as static but also flagged potential Node islands (including Ink, React, Yoga and Effect), 43 checked conversions, and a possible Node behavior difference at `src/approvals/approvals.ts:253` (SC6001). This was an analysis only. Native linkage and behavior of the real bridge remain unverified.
- `node smoke.ts` checks split bracketed paste, grapheme deletion, wheel, keyboard, resizes, a click after resize, Markdown emphasis and the stock editor. The stock Textarea receives Enter by itself as submit, Ctrl+J as newline, and CRLF paste as multiline input. In six columns `abc 東` leaves the cursor at x=5, the trailing cell of 東. Leave a spare cell or handle the exact-width boundary explicitly.
- In the shared model, some literal pastes such as `enter` alias command names. A production input path should keep paste distinct. Mouse capture here requests clicks and wheel only. Use the terminal's selection modifier to select, or disable capture. The SDK's key reader waits 25 ms for another byte after a lone Escape.

## Fit

The examples [agent-chat](https://github.com/vercel-labs/tui/blob/main/examples/agent-chat.ts) and [hello](https://github.com/vercel-labs/tui/blob/main/examples/hello.ts) demonstrate Markdown layout, Textarea, scroll following and state updates. I read the shipped examples and SDK sources under `node_modules/tui/scriptc`, including the cell renderer, key reader, terminal loop and multiline editing. The full transcript pass in agent-chat would grow with history. The shared scenario instead draws a viewport. Pinned t3code's `ProjectionStore.getThreadSnapshotWindow` and `timelineScrollAnchoring.ts` further separate retained pending cards, history anchors and follow state. Those belong in the production model independently of the renderer.

For a new Node client the library is compelling. It supports incremental cell output, event-driven redraw, mouse, Markdown, Unicode widths, a multiline component and unusually direct test probes. In Regent the `runApp` loop and Ink would compete for raw input, signals, paste and alternate-screen modes. A complete switch would require porting the current React state and focus handling, lifecycle cleanup and Ink tests, despite reuse of pure line projections. An incremental route could use just the library's Markdown or editing primitives behind the existing screen owner. The native toolchain also needs a host compiler, platform-specific runtime packs and binary distribution. A successful native miniature alone does not establish a native build of the existing Effect and React client.
